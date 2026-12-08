// 照护界面插件的浏览器半侧。
// 外面是 dsh 原样的聊天窗口；只有当前会话的智能体是"照护主智能体"（care-lead）时，界面才变成照护模式：
//   - 首屏：今日照护工作台；任务、用药、测量与日历通过认证 RPC 保存到 SQLite；
//   - 对话：每轮末尾把 present_care_answer 的结构化答复渲染成答复卡片（急症时是红色横幅 + 拨打 120）；
//   - 右侧栏：照护对象、本次答复依据、用到的档案记录、待确认的新情况、参与核查的子智能体；
//   - 老人档案页：盖在对话区上的整页档案。
// 不经过构建工具，按 dsh 客户端模块的格式手写（window.__ModuleLoader__.load）。改完保存会热重载，没生效就刷新。
//
// 数据从哪来：
//   - 当前智能体：会话摘要 projectionValues.agentPreset（useSessions）；
//   - 答复内容：对话数据里 present_care_answer 这次工具调用的参数（useChat）；
//   - 老人档案：已认证的 careMemory RPC，读取持久化上下文记忆。
window.__ModuleLoader__.load({
	id: "dsh-elder-care",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const React = require("react");
		const ReactDOM = require("react-dom");
		const h = React.createElement;
		const { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } = React;

		const PRESET = "care-lead"; // 进入照护模式的智能体
		const DEFAULT_PRESET = "standard"; // 退出照护助手时切回的智能体（dsh 的默认）
		const STORAGE_ACTIVE = "care-ui.active";
		const STORAGE_LAST_NORMAL = "care-ui.last-normal-session";
		const ANSWER_TOOL = "present_care_answer";
		const SUBAGENT_TOOL = "subagent";
		const SUBAGENTS = [
			{ id: "care-med", label: "用药核查" },
			{ id: "care-plan", label: "照护计划" },
			{ id: "care-knowledge", label: "知识检索" }
		];
		const QUICK_QUESTIONS = [
			{ label: "这个药能不能吃", text: "他想吃（药名），和现在吃的药有没有冲突？" },
			{ label: "他有点不舒服", text: "他今天（症状），需要注意什么？" },
			{ label: "饮食和运动", text: "根据他的情况，平时饮食和运动要注意什么？" }
		];
		const SIDE_WIDTH = 320; // 右侧栏宽度
		const WIDE_MIN = 980; // 对话区不小于这个宽度才显示右侧栏，否则依据并进答复卡片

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

		// ── 插件内共享状态：持久照护模式、当前页面、老人档案与会话归属映射 ───────────────
		let snapshot = {
			active: readSavedActive() === true,
			page: "today",
			patients: {},
			activePatientId: null,
			roster: [],
			sessionMap: {},
			archivedIds: [],
			sessionId: null,
			memoryError: "",
			createForm: false,
			switching: false
		};
		let memoryApi;
		async function memoryDirect(method, request = {}) {
			if (!memoryApi) throw new Error("记忆服务正在连接，请稍候刷新。");
			const result = await memoryApi[method](request);
			if (!result.ok) throw new Error(result.error.message);
			return result.value;
		}
		async function memoryCall(method, request = {}) {
			if (!memoryApi) throw new Error("记忆服务正在连接，请稍候刷新。");
			const session = request.session_id || snapshot.sessionId;
			if (!session) throw new Error("请先进入照护会话。");
			const result = await memoryApi[method]({ ...request, session_id: session });
			if (!request.session_id && session !== snapshot.sessionId) throw new Error("会话已切换，请在当前会话重试。");
			if (!result.ok) throw new Error(result.error.message);
			return result.value;
		}
		const setPatient = (patient, extra = {}) => setCare({
			patients: { ...snapshot.patients, [patient.id]: patient },
			activePatientId: patient.id,
			roster: patient.roster || snapshot.roster,
			sessionMap: patient.sessionMap || snapshot.sessionMap,
			memoryError: "",
			...extra
		});
		async function refreshMemory(explicitSessionId) {
			const session = explicitSessionId ?? snapshot.sessionId;
			if (!memoryApi) return;
			if (!session) {
				try { const info = await memoryDirect("overview", snapshot.activePatientId ? { patient_id: snapshot.activePatientId } : {}); setPatient(info); }
				catch (error) { setCare({ memoryError: error.message }); }
				return;
			}
			try { const patient = await memoryCall("read", { session_id: session }); setPatient(patient); }
			catch (error) { if (session === snapshot.sessionId) setCare({ memoryError: error.message }); }
		}
		const subscribers = new Set();
		const setCare = (patch) => {
			snapshot = { ...snapshot, ...patch };
			for (const fn of subscribers) fn();
		};
		const subscribeCare = (fn) => {
			subscribers.add(fn);
			return () => subscribers.delete(fn);
		};
		const useCare = () => useSyncExternalStore(subscribeCare, () => snapshot);

		/** 筛选仅属于指定老人的照护会话（排除普通 dsh 会话、其他老人的会话、子智能体会话与已归档会话）。 */
		function sessionsForElder(listState, sessionMap, archivedIds, patientId, activeSessionId) {
			if (!listState?.ids || !patientId) return [];
			const archived = archivedIds instanceof Set ? archivedIds : new Set(archivedIds || []);
			const rows = [];
			let hasActiveBlank = false;
			const ordered = [...listState.ids].sort((a, b) => (listState.byId?.[b]?.updatedAt ?? 0) - (listState.byId?.[a]?.updatedAt ?? 0));
			for (const id of ordered) {
				const row = listState.byId?.[id];
				if (!row || row.parentId || row.origin === "subagent") continue;
				if (archived.has(id)) continue;
				if (row.projectionValues?.agentPreset !== PRESET) continue;
				if (sessionMap?.[id] !== patientId) continue;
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
		exports.sessionsForElder = sessionsForElder;

		let careRuntime = {
			enter: async () => {},
			leave: () => {},
			switchElder: async (patientId) => { setPatient(await memoryCall("selectPatient", { patient_id: patientId })); },
			newCareChat: async () => {},
			openElderSession: () => {},
			archiveElderSession: async () => {}
		};

		// ── 从 dsh 的对话数据里取照护需要的内容 ─────────────────────────────────
		// 选择器只返回字符串：dsh 的 useChat 用返回值是否变化来决定要不要重绘。
		const chatNodes = (s) => {
			const byKey = s?.nodes?.byKey;
			if (!byKey) return [];
			return byKey instanceof Map ? [...byKey.values()] : Object.values(byKey);
		};
		const toolCall = (node) => {
			const root = node.data?.root;
			if (!root) return null;
			return {
				name: root.call?.name ?? root.name,
				raw: root.call?.argsRaw ?? root.argsRaw ?? "",
				turn: node.location?.turn?.turn,
				seq: node.anchorSeq ?? 0
			};
		};
		/** 某一轮（不传则整段对话）里最后一次 present_care_answer 的参数原文。 */
		function answerRaw(s, turnNo) {
			let best = null;
			for (const node of chatNodes(s)) {
				if (node.kind !== "tool-call") continue;
				// 只有成功提交的答复才呈现，版本检查失败时不展示旧结论。
				if (node.data?.root?.kind !== "tool-result" || node.data.root.isError) continue;
				const call = toolCall(node);
				if (call === null || call.name !== ANSWER_TOOL) continue;
				if (turnNo !== undefined && call.turn !== turnNo) continue;
				if (best === null || call.seq >= best.seq) best = call;
			}
			return best === null ? "" : best.raw;
		}
		/** 最后一条用户消息之后委派过的子智能体编号，逗号分隔。 */
		function participantsKey(s) {
			const nodes = chatNodes(s);
			let lastUser = -1;
			for (const node of nodes) if (node.kind === "user") lastUser = Math.max(lastUser, node.anchorSeq ?? 0);
			const used = new Set();
			for (const node of nodes) {
				if (node.kind !== "tool-call" || (node.anchorSeq ?? 0) < lastUser) continue;
				const call = toolCall(node);
				if (call === null || call.name !== SUBAGENT_TOOL) continue;
				try {
					const preset = JSON.parse(call.raw).agent_preset;
					if (typeof preset === "string") used.add(preset);
				} catch {
					// 参数还在流式生成，下次更新再看。
				}
			}
			return [...used].sort().join(",");
		}
		const strings = (value) => Array.isArray(value) ? value.filter((item) => typeof item === "string" && item.trim() !== "") : [];
		/** 把工具参数整理成界面用的答复；参数没生成完或不合法时返回 null。 */
		function parseAnswer(raw) {
			if (raw === "") return null;
			let a;
			try {
				a = JSON.parse(raw);
			} catch {
				return null;
			}
			if (a === null || typeof a !== "object" || typeof a.headline !== "string") return null;
			const objects = (value) => Array.isArray(value) ? value.filter((item) => item !== null && typeof item === "object") : [];
			return {
				mode: a.mode === "direct" && a.level !== "emergency" ? "direct" : "guidance",
				level: a.level === "emergency" || a.level === "caution" ? a.level : "info",
				headline: a.headline,
				summary: typeof a.summary === "string" ? a.summary : "",
				details: strings(a.details),
				reasons: objects(a.reasons).filter((r) => typeof r.text === "string").map((r) => ({
					text: r.text,
					evidence: Array.isArray(r.evidence) ? r.evidence.filter((n) => Number.isInteger(n)) : []
				})),
				evidence: objects(a.evidence).filter((e) => typeof e.title === "string"),
				profileFacts: strings(a.profile_facts),
				memoryRevision: Number.isInteger(a.memory_revision) ? a.memory_revision : undefined,
				actions: strings(a.actions),
				warnings: strings(a.warnings),
				needsDoctor: strings(a.needs_doctor),
				noEvidence: strings(a.no_evidence),
				newFacts: objects(a.new_facts).filter((f) => typeof f.content === "string"),
				followUp: a.follow_up !== null && typeof a.follow_up === "object" && typeof a.follow_up.question === "string"
					? { question: a.follow_up.question, options: strings(a.follow_up.options) }
					: null,
				safetyRule: typeof a.safety_rule === "string" ? a.safety_rule : ""
			};
		}
		const presetOf = (useSessions, sessionId) => useSessions((s) => s.byId[sessionId]?.projectionValues?.agentPreset);

		// ── 小部件 ─────────────────────────────────────────────────────────────
		const ICONS = {
			heart: ["M12 21s-8-5.2-8-11.2A4.6 4.6 0 0 1 12 6.6a4.6 4.6 0 0 1 8 3.2C20 15.8 12 21 12 21z"],
			alert: ["M12 3l10 18H2z", "M12 10v5", "M12 18v.5"],
			check: ["M5 12l5 5 9-10"],
			phone: ["M5 4h4l2 5-3 2a11 11 0 0 0 5 5l2-3 5 2v4a2 2 0 0 1-2 2A17 17 0 0 1 3 6a2 2 0 0 1 2-2z"],
			back: ["M15 5l-7 7 7 7"],
			arrow: ["M9 5l7 7-7 7"],
			chat: ["M4 5h16v11H8l-4 4z"],
			user: ["M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z", "M4 20c1.5-4 4.5-6 8-6s6.5 2 8 6"],
			today: ["M3 3h7v7H3z", "M14 3h7v7h-7z", "M3 14h7v7H3z", "M14 14h7v7h-7z"],
			medicine: ["M8 4a5 5 0 0 1 7 7l-5 5a5 5 0 0 1-7-7z", "M6 6l7 7", "M17 15h4v6h-6v-4"],
			record: ["M5 3h14v18H5z", "M8 8h8", "M8 12h8", "M8 16h5"],
			calendar: ["M3 5h18v16H3z", "M7 3v4", "M17 3v4", "M3 10h18"],
			plus: ["M12 5v14", "M5 12h14"],
			exit: ["M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4", "M16 17l5-5-5-5", "M21 12H9"],
			close: ["M6 6l12 12", "M18 6l-12 12"]
		};
		function Icon({ name, size = 18 }) {
			return h("svg", {
				width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
				strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", className: "care-icon"
			}, ICONS[name].map((d, i) => h("path", { key: i, d })));
		}
		/** 心形 + 十字的标志。 */
		function CareMark({ size = 24 }) {
			return h("svg", { width: size, height: size, viewBox: "0 0 24 24", role: "img", "aria-label": "养老照护助手", className: "care-mark" },
				h("path", { d: ICONS.heart[0], style: { fill: "var(--care-accent)" } }),
				h("path", { d: "M12 9.2v5.6M9.2 12h5.6", style: { stroke: "var(--care-on-accent)" }, strokeWidth: 1.8, strokeLinecap: "round", fill: "none" }));
		}
		const Chip = ({ tone = "tint", children }) => h("span", { className: `care-chip care-chip-${tone}` }, children);
		const factsOfType = (patient, type) => (patient?.facts ?? []).filter((fact) => fact.type === type && ["已确认", "用户确认"].includes(fact.status) && fact.temporal === "当前适用");
		const shortName = (patient) => (patient?.displayName ?? "").split(/[（(]/)[0].trim() || patient?.id || "";
		const patientMeta = (patient) => [typeof patient?.age === "number" ? `${patient.age} 岁` : "", patient?.sex ?? ""].filter(Boolean).join(" · ");
		/** 档案里药物记录的第一段是药名，例如"华法林，长期服用……"取"华法林"。 */
		const drugName = (fact) => fact.content.split(/[，,。；;]/)[0].trim();

		// ── 答复卡片（每轮末尾：正面直答家属问题，依据统一放右侧栏）───────────────
		function AnswerCard({ answer, onAsk }) {
			const a = answer;
			const [asked, setAsked] = useState(false);
			const list = (items) => h("ul", { className: "care-list" }, items.map((text, i) => h("li", { key: i }, text)));
			const followUpNode = a.followUp === null ? null : h("div", { className: "care-follow" },
				h("div", { className: "care-follow-q" }, a.followUp.question),
				a.followUp.options.length ? h("div", { className: "care-options" }, a.followUp.options.map(option => h("button", {
					key: option, type: "button", className: "care-option", disabled: asked,
					onClick: () => { setAsked(true); onAsk(option); }
				}, option))) : null);

			if (a.mode === "direct") return h("article", { className: "care-direct" },
				a.summary ? h("p", null, a.summary) : null,
				a.details.length ? list(a.details) : null,
				followUpNode);

			const emergencySteps = a.level === "emergency" ? [...a.details, ...a.actions] : a.details;
			return h("article", { className: `care-card care-level-${a.level}` },
				h("header", { className: "care-verdict" },
					h(Icon, { name: a.level === "info" ? "check" : "alert", size: a.level === "emergency" ? 28 : 22 }),
					h("div", { className: "care-verdict-text" },
						h("div", { className: "care-headline" }, a.headline),
						a.summary === "" ? null : h("div", { className: "care-summary" }, a.summary)),
					a.level === "emergency"
						? h("a", { className: "care-call", href: "tel:120" }, h(Icon, { name: "phone", size: 20 }), "拨打 120")
						: null),
				h("div", { className: "care-card-body" },
					emergencySteps.length === 0 ? null : list(emergencySteps),
					a.warnings.length === 0 ? null : h("section", { className: "care-box care-box-danger" },
						a.warnings.map((text, i) => h("div", { key: i, className: "care-box-line" }, text))),
					followUpNode));
		}
		function EvidenceItem({ index, item }) {
			return h("div", { className: "care-evidence" },
				h("div", { className: "care-evidence-head" }, h("span", { className: "care-ref" }, `依据 ${index}`), h("span", { className: "care-evidence-title" }, item.title)),
				h("div", { className: "care-meta" }, [item.source, item.version].filter((v) => typeof v === "string" && v !== "").join(" · ")),
				typeof item.quote === "string" && item.quote !== "" ? h("div", { className: "care-quote" }, `“${item.quote}”`) : null);
		}
		/** 每轮末尾的插槽组件：这一轮有 present_care_answer 就渲染答复卡片。 */
		function CareTurnTail({ turn, sessionId, useSessions, useChat, ask }) {
			const preset = presetOf(useSessions, sessionId);
			const raw = useChat((s) => answerRaw(s, turn?.turn));
			const answer = useMemo(() => parseAnswer(raw), [raw]);
			if (preset !== PRESET || answer === null) return null;
			return h(AnswerCard, { answer, onAsk: ask });
		}
		/** 工作步骤列表里，这次工具调用只显示一行说明（内容已经在答复卡片里）。 */
		function AnswerToolRow({ block }) {
			// dsh 的工具调用数据：有 kind 字段表示已经有结果，否则参数还在生成中。
			const done = block !== undefined && block !== null && "kind" in block;
			return h("div", { className: "care-tool-row" },
				done ? h(Icon, { name: "check", size: 14 }) : null, done ? "已整理成答复卡片" : "正在整理答复……");
		}

		// ── 右侧栏 ─────────────────────────────────────────────────────────────
		function FactRow({ fact }) {
			return h("div", { className: "care-fact" },
				h(Chip, { tone: fact.status === "已确认" ? "tint" : "warn" }, fact.status),
				h("div", { className: "care-fact-text" },
					h("div", null, fact.content),
					h("div", { className: "care-meta" }, `来源：${fact.source} · ${fact.recordedAt}`)));
		}
		function PatientSwitcher({ patient, onCreate, compact = false }) {
			const care = useCare();
			const [busy, setBusy] = useState(false);
			const [error, setError] = useState("");
			const select = async e => {
				const id = e.target.value;
				if (busy || care.switching || id === patient.id) return;
				setBusy(true); setError("");
				try { await careRuntime.switchElder(id); }
				catch (e) { setError(e.message); }
				finally { setBusy(false); }
			};
			return h("div", { className: `care-patient-switcher${compact ? " care-patient-switcher-inline" : ""}`, role: "group", "aria-label": "照护对象切换" },
				h("label", { className: "care-patient-select" }, "切换老人", h("select", {
					"aria-label": "切换老人", value: patient.id, disabled: busy || care.switching, onChange: select
				}, care.roster.map(p => h("option", { key: p.id, value: p.id }, `${p.isDemo ? "演示 · " : ""}${p.displayName}`)))),
				h("button", { type: "button", className: "care-btn", disabled: busy || care.switching, onClick: onCreate }, "新建老人档案"),
				error ? h("div", { role: "alert", className: "care-memory-error care-switch-note" }, error) : null);
		}
		function PatientCard({ patient, onCreate }) {
			const drugs = factsOfType(patient, "用药").map(drugName);
			return h("section", { className: "care-panel" },
				h("h2", { className: "care-panel-title" }, "照护对象"),
				h("div", { className: "care-patient" },
					h("span", { className: "care-avatar" }, shortName(patient).slice(-1)),
					h("div", null,
						h("div", { className: "care-patient-name" }, shortName(patient)),
						h("div", { className: "care-meta" }, patientMeta(patient)))),
				drugs.length === 0 ? null : h("div", { className: "care-meta" }, `档案药物记录：${drugs.join("、")}`),
				h(PatientSwitcher, { key: patient.id, patient, onCreate }));
		}
		const HIGH_RISK_TYPE_UI = /^(过敏|药物过敏|食物过敏|用药|药物|处方|疾病|诊断|既往史|病史|症状|不适|体征|急症)$/;
		const HIGH_RISK_CONTENT_UI = /(过敏|确诊|处方|停药|换药|加量|减量|停服|改吃|自行停|华法林|阿司匹林|布洛芬|头孢|青霉素|胰岛素|硝苯地平|氨氯地平|美托洛尔|他汀|氯吡格雷|利伐沙班|达比加群)/;
		const UNCERTAIN_QUOTE_UI = /(好像|似乎|大概|不确定|记不清|不知道是不是|怀疑|听说)/;
		const LONG_TERM_TRAIT_UI = /(耐受|不耐受|拉肚子|腹泻|腹胀|不能吃|不能喝|别吃|别喝|忌口|习惯|喜欢|爱吃|爱喝|偏好|长期|平时|一直|每次|疫苗|接种|预约|胃镜|肠镜|检查|复查|复诊|门诊|陪诊|陪同|助行器|拐杖|轮椅|听力|视力|假牙|独居|照护需求)/;
		const DAILY_LOG_TYPE_UI = /^(饮食|日常饮食|饮水|睡眠|排便|活动|日常活动|日常起居|起居|日常照护|日常照护记录|今日照护|照护记录|生活起居)$/;
		const DAILY_ROUTINE_UI = /(今天|今早|早上|上午|中午|下午|晚上|刚才|昨晚|半碗|一碗|一杯|吃了|喝了|晒.{0,4}太阳|散步|溜达|走动|睡了|午觉|午睡|大便|小便|排便)/;
		function classifyNewFactUi(fact, patient) {
			const matched = (patient?.facts ?? []).find((f) => f.content === fact.content && (!fact.type || f.type === fact.type));
			if (matched) return matched.status === "待确认" ? { tone: "warn", label: "待确认" } : { tone: "tint", label: "已自动入档" };
			const t = (fact.type ?? "").trim(), c = (fact.content ?? "").trim(), q = (fact.source_quote ?? "").trim();
			if (fact.supersedes || HIGH_RISK_TYPE_UI.test(t) || HIGH_RISK_CONTENT_UI.test(c) || UNCERTAIN_QUOTE_UI.test(q)) return { tone: "warn", label: "待确认" };
			if (!LONG_TERM_TRAIT_UI.test(`${t} ${c}`) && (DAILY_LOG_TYPE_UI.test(t) || ((t === "生活方式" || t.includes("日常") || t.includes("起居")) && DAILY_ROUTINE_UI.test(`${c} ${q}`)))) return { tone: "tint", label: "已记入照护记录" };
			return { tone: "tint", label: "已自动入档" };
		}
		function CareSide({ patient, answer, participants, onCreatePatient }) {
			const facts = answer === null ? [] : answer.profileFacts
				.map((id) => (patient?.facts ?? []).find((fact) => id.includes("@")
					? `${fact.id}@${fact.version}` === id
					: fact.id === id && answer.memoryRevision === patient?.revision)).filter(Boolean);
			const monitor = factsOfType(patient, "监测");
			const newItems = answer === null ? [] : answer.newFacts.map((fact) => ({ fact, badge: classifyNewFactUi(fact, patient) }));
			const hasPendingNew = newItems.some((x) => x.badge.label === "待确认");
			return h("aside", { className: "care-side", "aria-label": "照护信息" },
				patient === undefined
					? h("section", { className: "care-panel care-muted" }, "正在读取老人档案……")
					: h(PatientCard, { patient, onCreate: onCreatePatient }),
				answer !== null && answer.level === "emergency" && answer.safetyRule !== "" ? h("section", { className: "care-panel" },
					h("h2", { className: "care-panel-title" }, "触发的安全规则"),
					h("div", { className: "care-box care-box-danger care-rule" }, h(Icon, { name: "alert", size: 18 }),
						h("div", null, h("div", { className: "care-rule-name" }, answer.safetyRule), h("div", null, "先提示就医，再继续其他核查")))) : null,
				answer !== null && answer.evidence.length > 0 ? h("section", { className: "care-panel" },
					h("h2", { className: "care-panel-title" }, "本次答复依据"),
					answer.evidence.map((item, i) => h(EvidenceItem, { key: i, index: i + 1, item }))) : null,
				facts.length > 0 ? h("section", { className: "care-panel" },
					h("h2", { className: "care-panel-title" }, "用到的档案记录"),
					facts.map((fact) => h(FactRow, { key: fact.id, fact }))) : null,
				answer !== null && answer.profileFacts.length > facts.length ? h("section", { className: "care-panel care-meta" }, "部分档案引用缺少版本或已经更新，请在老人档案中查看来源与版本，不要把当前记录当成当时的记录。") : null,
				newItems.length > 0 ? h("section", { className: "care-panel" },
					h("h2", { className: "care-panel-title" }, "本次记录的新情况"),
					h("div", { className: "care-meta" }, hasPendingNew ? "涉及用药、过敏、疾病或症状的信息需在老人档案核对；其余明确情况已自动保存" : "已根据原话自动保存，如有出入可在照护记录或老人档案中撤回"),
					newItems.map(({ fact, badge }, i) => h("div", { key: i, className: "care-fact" },
						h(Chip, { tone: badge.tone }, badge.label),
						h("div", { className: "care-fact-text" }, h("div", null, fact.content), h("div", { className: "care-meta" }, fact.type ?? ""))))) : null,
				answer === null && monitor.length > 0 ? h("section", { className: "care-panel" },
					h("h2", { className: "care-panel-title" }, "最近监测"),
					monitor.map((fact) => h(FactRow, { key: fact.id, fact }))) : null,
				participants.length > 0 ? h("section", { className: "care-panel" },
					h("h2", { className: "care-panel-title" }, "参与核查"),
					SUBAGENTS.filter(agent => participants.includes(agent.id)).map((agent) => h("div", { key: agent.id, className: "care-row" },
						h("span", null, agent.label),
						h("span", { className: "care-accent-text" }, "已参与")))) : null);
		}

		// ── 左侧栏里的照护对象、导航与当前老人独立会话列表（插在 dsh 侧边栏的标志行下面）───
		function CareNav({ page, pending, patient, sessionId, useSessions, onPage, onCreatePatient, onLeave }) {
			const care = useCare();
			const listState = useSessions ? useSessions((s) => s) : null;
			const elderSessions = useMemo(
				() => sessionsForElder(listState, care.sessionMap, care.archivedIds, patient?.id, sessionId),
				[listState, care.sessionMap, care.archivedIds, patient?.id, sessionId]
			);
			const item = (id, icon, label, extra) => h("button", {
				type: "button", className: `care-nav-item${page === id ? " care-nav-on" : ""}`,
				"aria-current": page === id ? "page" : undefined, onClick: () => onPage(id)
			}, h(Icon, { name: icon, size: 18 }), h("span", null, label), extra);
			const elderLabel = patient ? shortName(patient) : "当前老人";
			return h("div", { className: "care-sidebar", "aria-label": "照护侧边栏" },
				patient ? h("div", { className: "care-sidebar-elder" },
					h("div", { className: "care-sidebar-elder-head" },
						h("span", { className: "care-avatar care-avatar-sm" }, elderLabel.slice(-1) || "护"),
						h("select", {
							className: "care-sidebar-elder-select",
							"aria-label": "切换当前照护老人",
							value: patient.id,
							disabled: care.switching,
							onChange: (e) => { if (e.target.value !== patient.id) careRuntime.switchElder(e.target.value); }
						}, care.roster.map((p) => h("option", { key: p.id, value: p.id }, `${p.isDemo ? "演示 · " : ""}${shortName(p)}`))),
						h("button", {
							type: "button", className: "care-sidebar-icon-btn", title: "新建老人档案", "aria-label": "新建老人档案",
							disabled: care.switching, onClick: onCreatePatient
						}, h(Icon, { name: "plus", size: 15 })))) : null,
				h("nav", { className: "care-nav", "aria-label": "照护导航" },
					h("div", { className: "care-nav-label" }, "照护工作台"),
					item("today", "today", "今日照护", null),
					item("profile", "user", "老人档案", pending > 0 ? h(Chip, { tone: "warn" }, `${pending} 条待确认`) : null),
					item("medications", "medicine", "用药管理", null),
					item("records", "record", "照护记录", null),
					item("calendar", "calendar", "照护日历", null),
					item("chat", "chat", "咨询对话", null)),
				h("section", { className: "care-chat-section", "aria-label": `${elderLabel} 的对话记录` },
					h("div", { className: "care-chat-head" },
						h("span", { className: "care-nav-label" }, `${elderLabel} 的对话`),
						h("button", {
							type: "button", className: "care-new-chat-btn", disabled: care.switching,
							onClick: () => careRuntime.newCareChat()
						}, h(Icon, { name: "plus", size: 14 }), "新建对话")),
					h("div", { className: "care-chat-list", role: "list" },
						elderSessions.length === 0
							? h("div", { className: "care-chat-empty care-meta" }, "暂无历史对话，点上方「新建对话」开始咨询")
							: elderSessions.map((row) => {
								const active = row.id === sessionId && page === "chat";
								const current = row.id === sessionId;
								const title = row.blank ? "新对话" : (row.title?.trim() || "照护咨询对话");
								return h("div", {
									key: row.id, role: "listitem",
									className: `care-chat-row${active ? " care-chat-row-on" : current ? " care-chat-row-current" : ""}`
								},
								h("button", {
									type: "button", className: "care-chat-open",
									"aria-current": active ? "page" : undefined,
									title,
									onClick: () => careRuntime.openElderSession(row.id)
								}, h(Icon, { name: "chat", size: 15 }), h("span", { className: "care-chat-title" }, title)),
								!row.blank ? h("button", {
									type: "button", className: "care-chat-archive", title: "归档此对话", "aria-label": `归档对话：${title}`,
									onClick: (e) => { e.stopPropagation(); careRuntime.archiveElderSession(row.id); }
								}, h(Icon, { name: "close", size: 13 })) : null);
							}))),
				h("div", { className: "care-sidebar-foot" },
					h("button", { type: "button", className: "care-exit-btn", onClick: onLeave },
						h(Icon, { name: "exit", size: 16 }), h("span", null, "退出养老照护助手"))));
		}

		// ── 电脑端照护工作台 ──────────────────────────────────────────────────
		const careToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
		const careTime = () => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
		const activeOn = (item, day) => item.kind === "plan" ? item.startDate <= day && (!item.endDate || item.endDate >= day)
			: item.date <= day && (item.repeat === "daily" || item.date === day) && (!item.endDate || item.endDate >= day);
		const PAGE_NAMES = { today: "今日照护", medications: "用药管理", records: "照护记录", calendar: "照护日历", profile: "老人档案", chat: "咨询对话" };
		const UNITS = { 血压: "mmHg", 血糖: "mmol/L", 体温: "℃", 体重: "kg" };
		const observationText = item => item.category === "血压" ? `${item.systolic}/${item.diastolic} mmHg`
			: UNITS[item.category] ? `${item.value} ${UNITS[item.category]}` : item.content;
		const itemText = item => item.kind === "observation" ? `${item.category} · ${observationText(item)}`
			: item.kind === "plan" ? `${item.name} · ${item.dose} · ${item.times.join("、")}`
			: item.kind === "dose" ? `${item.planSnapshot.name} · ${item.status}`
			: item.kind === "completion" ? `${item.title} · ${item.done ? "已完成" : "未完成"}` : item.title || "照护任务";
		const itemDetail = item => item.kind === "plan" ? `${item.startDate} 至 ${item.endDate || "未填结束日期"} · 来源：${item.source}`
			: item.kind === "dose" ? `${item.date} ${item.time} · ${item.planSnapshot.dose}${item.takenAt ? " · 实际服药：" + new Date(item.takenAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : ""}`
			: `${item.date || ""} ${item.time || ""}${item.status ? " · " + item.status : ""}${item.owner ? " · " + item.owner : ""}`;
		function CareEmpty({ title, text, action, onClick }) {
			return h("div", { className: "care-empty" }, h("strong", null, title), h("p", null, text), action ? h("button", { type: "button", className: "care-btn care-primary", onClick }, action) : null);
		}
		function BloodPressureChart({ items }) {
			const points = items.filter(i => !i.retracted && i.category === "血压").slice().sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
			if (points.length < 2) return h("div", { className: "care-chart-empty care-meta" }, points.length ? "已记录 1 次血压，再记录一次后显示趋势。" : "记录血压后，这里会显示最近 30 天的变化。");
			const stamps = points.map(p => new Date(`${p.date}T${p.time}:00+08:00`).getTime());
			const minX = stamps[0], spanX = Math.max(stamps.at(-1) - minX, 1);
			const values = points.flatMap(p => [p.systolic, p.diastolic]), minY = Math.floor((Math.min(...values) - 10) / 10) * 10, maxY = Math.ceil((Math.max(...values) + 10) / 10) * 10;
			const x = i => 45 + ((stamps[i] - minX) / spanX) * 500, y = v => 165 - (v - minY) / (maxY - minY) * 135;
			return h("div", { className: "care-chart" },
				h("div", { className: "care-row care-meta" }, h("span", null, "最近 30 天血压 · mmHg"), h("span", null, "蓝：收缩压　橙：舒张压")),
				h("svg", { viewBox: "0 0 600 210", role: "img", "aria-label": `血压趋势，共 ${points.length} 次测量，数值可在下方记录中查看` },
					[0, 1, 2, 3].map(i => { const v = minY + (maxY - minY) * i / 3; return h("g", { key: i }, h("line", { x1: 45, x2: 555, y1: y(v), y2: y(v), stroke: "var(--care-border)" }), h("text", { x: 35, y: y(v) + 4, textAnchor: "end" }, Math.round(v))); }),
					["systolic", "diastolic"].map((key, n) => h("g", { key, fill: n ? "#B46A1B" : "var(--care-accent)" },
						h("polyline", { points: points.map((p, i) => `${x(i)},${y(p[key])}`).join(" "), fill: "none", stroke: n ? "#B46A1B" : "var(--care-accent)", strokeWidth: 2.5 }),
						points.map((p, i) => h("circle", { key: p.id, cx: x(i), cy: y(p[key]), r: 3.5 }, h("title", null, `${p.date} ${p.time}：${p.systolic}/${p.diastolic} mmHg`))))),
					h("text", { x: 45, y: 195 }, `${points[0].date} ${points[0].time}`), h("text", { x: 555, y: 195, textAnchor: "end" }, `${points.at(-1).date} ${points.at(-1).time}`)));
		}
		function CareItemForm({ form, day, busy, onSave, onCancel }) {
			const kind = form.kind, original = form.item;
			const [draft, setDraft] = useState(() => ({ actor: "家属", note: "", name: "", dose: "", source: "", times: "08:00", startDate: day, endDate: "",
				title: "", date: day, time: careTime(), repeat: "once", category: "血压", content: "", value: "", systolic: "", diastolic: "", location: "", owner: "家属", status: kind === "dose" ? "已服用" : "已安排",
				...original, ...(kind === "plan" && original ? { times: original.times.join("、") } : {}),
				actualDate: original?.takenAt ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(original.takenAt)) : day,
				actualTime: original?.takenAt ? new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(original.takenAt)) : careTime() }));
			const set = (key, value) => setDraft(d => ({ ...d, [key]: value }));
			const field = (key, label, props = {}) => h("label", null, label, h("input", { ...props, "aria-label": label, value: draft[key] ?? "", disabled: busy, onChange: e => set(key, e.target.value) }));
			const select = (key, label, options) => h("label", null, label, h("select", { "aria-label": label, value: draft[key], disabled: busy, onChange: e => set(key, e.target.value) }, options.map(v => h("option", { key: v, value: v }, ({ once: "仅一次", daily: "每天" })[v] || v))));
			const submit = e => {
				e.preventDefault();
				const item = { kind, actor: draft.actor, note: draft.note, ...(original ? { id: original.id, version: original.version } : {}) };
				if (kind === "plan") Object.assign(item, { name: draft.name, dose: draft.dose, source: draft.source, times: draft.times.split(/[,，、\s]+/).filter(Boolean), startDate: draft.startDate, endDate: draft.endDate || undefined });
				if (kind === "task") Object.assign(item, { title: draft.title, date: draft.date, time: draft.time || undefined, repeat: draft.repeat, endDate: draft.endDate || undefined });
				if (kind === "observation") Object.assign(item, { category: draft.category, date: draft.date, time: draft.time, content: draft.content,
					...(draft.category === "血压" ? { systolic: Number(draft.systolic), diastolic: Number(draft.diastolic) } : UNITS[draft.category] ? { value: Number(draft.value) } : {}) });
				if (kind === "appointment") Object.assign(item, { title: draft.title, date: draft.date, time: draft.time, location: draft.location, owner: draft.owner, status: draft.status });
				if (kind === "dose") return onSave({ planId: form.plan.id, date: day, time: form.time, status: draft.status, actor: draft.actor, note: draft.note,
					...(original ? { version: original.version } : {}), ...(draft.status === "已服用" ? { takenAt: new Date(`${draft.actualDate}T${draft.actualTime}:00+08:00`).toISOString() } : {}) });
				onSave(item);
			};
			const title = { plan: "用药计划", task: "照护任务", observation: "照护记录", appointment: "复诊与照护安排", dose: "服药记录" }[kind];
			return h("section", { className: "care-panel care-work-form", "aria-label": `${original ? "编辑" : "新增"}${title}` },
				h("div", { className: "care-row" }, h("h2", { className: "care-panel-title" }, `${original ? "编辑" : "新增"}${title}`), h("button", { type: "button", className: "care-link", disabled: busy, onClick: onCancel }, "取消")),
				h("form", { onSubmit: submit, className: "care-memory-edit" },
					kind === "plan" ? h(React.Fragment, null, h("p", { className: "care-meta" }, "请按已核实的处方或药单填写。此处登记用药安排，不自动生成或调整剂量。"),
						h("div", { className: "care-profile-fields" }, field("name", "药品名称", { required: true, maxLength: 100 }), field("dose", "每次剂量", { required: true, maxLength: 100, placeholder: "按处方填写" }),
							field("times", "每日时间", { required: true, placeholder: "08:00、20:00" }), field("source", "处方或药单来源", { required: true, maxLength: 300 }), field("startDate", "开始日期", { type: "date", required: true }), field("endDate", "结束日期（选填）", { type: "date", min: draft.startDate }))) : null,
					kind === "task" ? h("div", { className: "care-profile-fields" }, field("title", "任务名称", { required: true, maxLength: 200, placeholder: "例如：记录晚间血压" }), field("date", "开始日期", { type: "date", required: true }),
						field("time", "计划时间（选填）", { type: "time" }), select("repeat", "重复方式", ["once", "daily"].map(v => v)), field("endDate", "结束日期（选填）", { type: "date", min: draft.date })) : null,
					kind === "observation" ? h(React.Fragment, null, h("div", { className: "care-profile-fields" }, select("category", "记录类别", ["血压", "血糖", "体温", "体重", "饮食", "饮水", "睡眠", "排便", "活动", "不适", "其他"]),
						field("date", "记录日期", { type: "date", required: true, max: careToday() }), field("time", "发生或测量时间", { type: "time", required: true }),
						draft.category === "血压" ? h(React.Fragment, null, field("systolic", "收缩压（mmHg）", { type: "number", min: 1, max: 500, required: true }), field("diastolic", "舒张压（mmHg）", { type: "number", min: 1, max: 500, required: true }))
							: UNITS[draft.category] ? field("value", `测量数值（${UNITS[draft.category]}）`, { type: "number", step: "any", min: 0.01, max: 10000, required: true }) : null),
						h("label", null, "情况描述", h("textarea", { "aria-label": "情况描述", required: !UNITS[draft.category], maxLength: 2000, disabled: busy, value: draft.content, onChange: e => set("content", e.target.value), placeholder: "记录实际观察到的情况" }))) : null,
					kind === "appointment" ? h("div", { className: "care-profile-fields" }, field("title", "安排名称", { required: true, maxLength: 200, placeholder: "例如：门诊复查" }), field("date", "安排日期", { type: "date", required: true }),
						field("time", "安排时间", { type: "time", required: true }), field("location", "地点", { maxLength: 200 }), field("owner", "负责人", { required: true, maxLength: 60 }), select("status", "安排状态", ["已安排", "已完成", "已取消"])) : null,
					kind === "dose" ? h(React.Fragment, null, h("p", null, `${form.plan.name} · ${form.plan.dose} · 计划 ${day} ${form.time}`), select("status", "服药状态", ["已服用", "未服用", "延后", "待确认"]),
						draft.status === "已服用" ? h("div", { className: "care-profile-fields" }, field("actualDate", "实际服药日期", { type: "date", required: true, min: day, max: careToday() }), field("actualTime", "实际服药时间", { type: "time", required: true })) : null) : null,
					field("actor", "记录人", { required: true, maxLength: 60 }), field("note", "备注（选填）", { maxLength: 2000 }),
					h("button", { className: "care-btn care-primary", disabled: busy }, busy ? "正在保存…" : "保存")));
		}
		function CareWorkspace({ patient, page, background, onCreate, onChat }) {
			const [day, setDay] = useState(careToday);
			const [data, setData] = useState(null), [error, setError] = useState(""), [busy, setBusy] = useState(false), [form, setForm] = useState(null), [history, setHistory] = useState(null), [notice, setNotice] = useState("");
			const [category, setCategory] = useState("全部"), [showRetracted, setShowRetracted] = useState(false);
			const generation = useRef(0), mounted = useRef(true), saving = useRef(false);
			const call = (method, request = {}) => memoryCall(method, { ...request, expected_patient_id: patient.id });
			const load = async () => {
				if (saving.current) return;
				const token = ++generation.current;
				try { const value = await call("careRead", { date: day }); if (mounted.current && token === generation.current) { setData(value); setError(""); } }
				catch (e) { if (mounted.current && token === generation.current) setError(e.message); }
			};
			useEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current++; }; }, []);
			useEffect(() => { setData(null); setForm(null); setHistory(null); load(); const timer = setInterval(load, 30000); return () => { clearInterval(timer); generation.current++; }; }, [day]);
			useEffect(() => { setForm(null); setHistory(null); setNotice(""); const el = document.querySelector(".care-work-overlay"); if (el) el.scrollTop = 0; }, [page]);
			useEffect(() => { if (form) { const el = document.querySelector(".care-work-form"); el?.scrollIntoView({ block: "start", behavior: "smooth" }); el?.querySelector("input,select")?.focus({ preventScroll: true }); } }, [form]);
			const run = async (method, request) => {
				if (saving.current) return;
				saving.current = true; setBusy(true); setError(""); setNotice(""); ++generation.current;
				try { const value = await call(method, request); if (mounted.current) { setData(value); setForm(null); setNotice(method === "careComplete" ? "任务状态已更新。" : method === "careRetract" ? "记录已撤回，历史版本仍保留。" : "记录已保存。"); } }
				catch (e) { if (mounted.current) setError(e.message); }
				finally { saving.current = false; if (mounted.current) setBusy(false); }
			};
			const open = (kind, item) => { setForm({ kind, item }); setHistory(null); setError(""); };
			const historyOf = async item => { try { const values = await call("careHistory", { id: item.id }); if (mounted.current) setHistory(values); } catch (e) { setError(e.message); } };
			const actions = item => h("div", { className: "care-memory-actions" }, !item.retracted ? h("button", { type: "button", className: "care-link", disabled: busy, onClick: () => open(item.kind, item) }, "编辑") : null,
				h("button", { type: "button", className: "care-link", disabled: busy, onClick: () => historyOf(item) }, "修改历史"),
				item.kind === "observation" && !item.retracted ? h("button", { type: "button", className: "care-link care-muted", disabled: busy, onClick: () => run("careRetract", { id: item.id, version: item.version, actor: "家属", date: day }) }, "撤回") : null);
			if (page === "profile") return h(ProfilePage, { patient, background, onClose: () => setCare({ page: "today" }), onCreate });
			const plans = (data?.plans || []).filter(p => activeOn(p, day));
			const tasks = (data?.tasks || []).filter(t => activeOn(t, day));
			const observations = (data?.observations || []).filter(o => !o.retracted);
			const appointments = (data?.appointments || []).filter(a => a.date === day);
			const slots = plans.flatMap(plan => plan.times.map(time => ({ plan, time, entry: data.doses.find(d => d.planId === plan.id && d.time === time) }))).sort((a, b) => a.time.localeCompare(b.time));
			const completed = tasks.filter(t => data?.completions.some(c => c.taskId === t.id && c.done)).length;
			const taken = slots.filter(s => s.entry?.status === "已服用").length;
			const dosesView = () => slots.length ? h("div", { className: "care-dose-list" }, slots.map(({ plan, time, entry }) => h("div", { className: "care-task-row", key: plan.id + time },
				h("span", { className: "care-task-time" }, time), h("div", { className: "care-task-detail" }, h("strong", null, plan.name), h("div", { className: "care-meta" }, plan.dose),
					entry ? h("div", { className: "care-meta" }, `${entry.actor} · ${entry.takenAt ? new Date(entry.takenAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : entry.recordedAt.slice(0, 10)}${entry.note ? " · " + entry.note : ""}`) : null),
				h(Chip, { tone: entry?.status === "已服用" ? "tint" : "warn" }, entry?.status || "待确认"), h("button", { type: "button", className: "care-btn", disabled: busy || day > careToday(), onClick: () => { setForm({ kind: "dose", plan, time, item: entry }); setError(""); } }, "登记"),
				entry ? h("button", { type: "button", className: "care-link", onClick: () => historyOf(entry) }, "历史") : null)))
				: h(CareEmpty, { title: "当天没有用药计划", text: "按核实后的药单录入计划，之后可逐次登记服药情况。", action: "添加用药计划", onClick: () => open("plan") });
			const taskView = () => tasks.length ? tasks.map(task => {
				const completion = data.completions.find(c => c.taskId === task.id);
				return h("div", { className: "care-task-row", key: task.id }, h("input", { type: "checkbox", "aria-label": `完成任务：${task.title}`, checked: !!completion?.done, disabled: busy || day > careToday(), onChange: e => run("careComplete", { completion: { taskId: task.id, date: day, done: e.target.checked, actor: task.actor, ...(completion ? { version: completion.version } : {}) } }) }),
					h("div", { className: "care-task-detail" }, h("strong", { className: completion?.done ? "care-task-done" : "" }, task.title), h("div", { className: "care-meta" }, `${task.time || "时间待定"} · ${task.repeat === "daily" ? "每天" : "一次"} · ${task.actor}${task.note ? " · " + task.note : ""}`)), actions(task));
			}) : h(CareEmpty, { title: "还没有当天任务", text: "把需要做的照护事项记下来，完成后勾选。", action: "添加照护任务", onClick: () => open("task") });
			const appointmentView = items => items.length ? items.map(item => h("div", { className: "care-task-row", key: item.id }, h("span", { className: "care-task-time" }, item.time), h("div", { className: "care-task-detail" },
				h("strong", null, item.title), h("div", { className: "care-meta" }, `${item.date} · ${item.location || "地点未填写"} · ${item.owner}`), item.note ? h("div", { className: "care-meta" }, item.note) : null), h(Chip, { tone: item.status === "已取消" ? "warn" : "tint" }, item.status), actions(item))) : h("div", { className: "care-empty care-meta" }, "当天没有复诊或其他日历安排。");
			const section = (title, children, button, action) => h("section", { className: "care-panel care-work-section" }, h("div", { className: "care-section-head" }, h("h2", null, title), button ? h("button", { type: "button", className: "care-link", disabled: busy, onClick: action }, button) : null), children);
			const month = day.slice(0, 7), first = new Date(`${month}-01T00:00:00Z`), days = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
			const changeMonth = delta => { const next = new Date(`${month}-01T00:00:00Z`); next.setUTCMonth(next.getUTCMonth() + delta); setDay(next.toISOString().slice(0, 10)); };
			return h("div", { className: "care-work", style: { background }, "aria-label": "养老照护工作台" },
				h("header", { className: "care-work-head" }, h("div", null, h("div", { className: "care-eyebrow" }, "养老照护助手"), h("h1", null, PAGE_NAMES[page]), h("p", null, `${shortName(patient)} · ${patientMeta(patient) || "基本资料待完善"}`)),
					h("div", { className: "care-work-head-actions" }, h("label", null, "查看日期", h("input", { type: "date", "aria-label": "查看日期", value: day, disabled: busy, onChange: e => { if (e.target.value) setDay(e.target.value); } })),
						h("button", { type: "button", className: "care-btn", disabled: busy, onClick: () => setDay(careToday()) }, "今天"),
						h("button", { type: "button", className: "care-btn", onClick: onChat }, h(Icon, { name: "chat" }), "照护咨询"),
						h("button", { type: "button", className: "care-btn care-primary", onClick: () => careRuntime.newCareChat() }, h(Icon, { name: "plus", size: 16 }), "新建对话"),
						h("button", { type: "button", className: "care-btn", onClick: () => careRuntime.leave() }, h(Icon, { name: "exit", size: 16 }), "退出照护助手"))),
				h("div", { className: "care-work-mobile-nav" }, Object.entries(PAGE_NAMES).map(([id, label]) => h("button", { type: "button", key: id, className: `care-tab${id === page ? " care-tab-on" : ""}`, onClick: () => setCare({ page: id }) }, label))),
				h("div", { className: "care-work-grid" }, h("main", { className: "care-work-main" },
					error ? h("div", { className: "care-memory-error", role: "alert" }, error, h("button", { type: "button", className: "care-link", onClick: load }, "重新读取")) : null,
					notice ? h("div", { className: "care-save-notice", role: "status" }, h(Icon, { name: "check", size: 16 }), notice) : null,
					form ? h(CareItemForm, { key: `${form.kind}:${form.item?.id || "new"}:${form.time || ""}`, form, day, busy, onCancel: () => setForm(null), onSave: item => run(form.kind === "dose" ? "careDose" : "careSave", form.kind === "dose" ? { dose: item } : { item, date: day }) }) : null,
					history ? section("修改历史", h("div", null, history.map((item, i) => h("div", { className: "care-history-row", key: item.version }, h("strong", null, `${i === 0 ? "最近版本" : "历史版本"} · ${item.retracted ? "已撤回 · " : ""}${itemText(item)}`),
						h("div", { className: "care-meta" }, itemDetail(item)), h("div", { className: "care-meta" }, `${item.actor} · ${new Date(item.recordedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}`), item.note ? h("div", null, item.note) : null))), "收起", () => setHistory(null)) : null,
					!data ? h("div", { className: "care-panel care-empty", role: "status" }, error ? "数据暂未加载成功，请重试。" : "正在读取照护记录…") : h(React.Fragment, null,
						page === "today" ? h(React.Fragment, null,
							h("div", { className: "care-stats" }, [["照护任务", `${completed} / ${tasks.length}`, "已完成"], ["计划服药", `${taken} / ${slots.length}`, "已登记服用"], ["当天记录", observations.filter(o => o.date === day).length, "条照护记录"], ["复诊与安排", appointments.filter(a => a.status === "已安排").length, "项已安排"]].map(([label, value, hint]) => h("div", { className: "care-stat", key: label }, h("span", null, label), h("strong", null, value), h("small", null, hint)))),
							section("照护任务", taskView(), "＋ 添加任务", () => open("task")),
							section("当天用药", dosesView(), "管理计划", () => setCare({ page: "medications" })),
							section("最近照护记录", observations.length ? observations.slice(0, 4).map(item => h("div", { className: "care-task-row", key: item.id }, h("div", { className: "care-task-detail" }, h("strong", null, itemText(item)), h("div", { className: "care-meta" }, `${item.date} ${item.time} · ${item.actor}`)))) : h("div", { className: "care-empty care-meta" }, "还没有照护记录。记录后会显示具体时间和内容。"), "＋ 记一笔", () => open("observation")),
							section("当天日历安排", appointmentView(appointments), "＋ 添加安排", () => open("appointment"))) : null,
						page === "medications" ? h(React.Fragment, null, section("当天服药记录", dosesView()), section("全部用药计划", data.plans.length ? h("div", { className: "care-table-wrap" }, h("table", { className: "care-table" }, h("thead", null, h("tr", null, ["药品 / 每次剂量", "每日时间", "有效日期", "来源", "操作"].map(t => h("th", { key: t }, t)))),
							h("tbody", null, data.plans.map(plan => h("tr", { key: plan.id }, h("td", null, h("strong", null, plan.name), h("div", { className: "care-meta" }, plan.dose)), h("td", null, plan.times.join("、")), h("td", null, `${plan.startDate} 至 ${plan.endDate || "未填结束日期"}`), h("td", null, plan.source), h("td", null, actions(plan))))))) : h("div", { className: "care-empty care-meta" }, "尚未录入用药计划，档案中的药名不会自动转换成剂量安排。"), "＋ 添加计划", () => open("plan"))) : null,
						page === "records" ? h(React.Fragment, null, section("健康趋势", h(BloodPressureChart, { items: data.observations })), section("最近 30 天记录", h(React.Fragment, null,
							h("div", { className: "care-record-filters" }, h("label", null, "记录类别", h("select", { "aria-label": "筛选记录类别", value: category, onChange: e => setCategory(e.target.value) }, ["全部", "血压", "血糖", "体温", "体重", "饮食", "饮水", "睡眠", "排便", "活动", "不适", "其他"].map(v => h("option", { key: v }, v)))), h("label", null, h("input", { type: "checkbox", checked: showRetracted, onChange: e => setShowRetracted(e.target.checked) }), "显示已撤回")),
							data.observations.filter(o => (showRetracted || !o.retracted) && (category === "全部" || o.category === category)).map(item => h("article", { className: "care-log-row", key: item.id }, h("div", { className: "care-section-head" }, h("strong", null, itemText(item)), item.retracted ? h(Chip, { tone: "warn" }, "已撤回") : null),
								h("div", { className: "care-meta" }, `${item.date} ${item.time} · ${item.actor}`), UNITS[item.category] && item.content ? h("p", null, item.content) : null, item.note ? h("p", { className: "care-meta" }, item.note) : null, actions(item))),
							!observations.length ? h(CareEmpty, { title: "还没有这一时段的记录", text: "可登记测量数据，也可记录饮食、睡眠和不适情况。" }) : null), "＋ 新增记录", () => open("observation"))) : null,
						page === "calendar" ? h(React.Fragment, null, section("照护日历", h(React.Fragment, null, h("div", { className: "care-calendar-toolbar" }, h("button", { type: "button", className: "care-btn", disabled: busy, onClick: () => changeMonth(-1), "aria-label": "上个月" }, "‹"), h("strong", null, `${month.slice(0, 4)} 年 ${Number(month.slice(5))} 月`), h("button", { type: "button", className: "care-btn", disabled: busy, onClick: () => changeMonth(1), "aria-label": "下个月" }, "›")),
							h("div", { className: "care-calendar-grid" }, ["一", "二", "三", "四", "五", "六", "日"].map(v => h("span", { className: "care-weekday", key: v }, v)),
								Array.from({ length: (first.getUTCDay() + 6) % 7 }, (_, i) => h("span", { key: "pad" + i })), Array.from({ length: days }, (_, i) => {
									const date = `${month}-${String(i + 1).padStart(2, "0")}`, items = data.appointments.filter(a => a.date === date && a.status !== "已取消");
									return h("button", { type: "button", key: date, className: `care-calendar-day${date === day ? " care-calendar-selected" : ""}`, "aria-label": `${date}，${items.length} 项安排`, "aria-pressed": date === day, disabled: busy, onClick: () => setDay(date) }, h("span", null, i + 1), items.length ? h("small", null, `${items.length} 项安排`) : null);
								}))), "＋ 添加安排", () => open("appointment")), section(`${day} 的安排`, appointmentView(appointments))) : null)),
					h("aside", { className: "care-work-side" }, h(PatientCard, { patient, onCreate }), h("section", { className: "care-panel" }, h("h2", { className: "care-panel-title" }, "快捷记录"),
						[["observation", "记录健康与照护"], ["task", "添加照护任务"], ["appointment", "安排复诊或陪诊"]].map(([kind, title]) => h("button", { type: "button", className: "care-btn", key: kind, onClick: () => open(kind) }, title))),
						patient.pending?.length ? h("section", { className: "care-panel" }, h("h2", { className: "care-panel-title" }, "待确认信息"), h("p", { className: "care-meta" }, `${patient.pending.length} 条对话报告等待核对。`), h("button", { type: "button", className: "care-link", onClick: () => setCare({ page: "profile" }) }, "去档案核对")) : null,
						h("section", { className: "care-panel care-meta" }, "待办和日历目前在页面内展示，请打开页面查看。尚未接入手机推送或后台定时提醒。"))));
		}

		// ── 老人档案页（盖在对话区上）───────────────────────────────────────────
		function MemoryRecord({ fact }) {
			const [busy, setBusy] = useState(false);
			const [error, setError] = useState("");
			const [editing, setEditing] = useState(false);
			const [edit, setEdit] = useState({ content: fact.content, type: fact.type, validFrom: fact.validFrom ?? "", validTo: fact.validTo ?? "" });
			const [history, setHistory] = useState(null);
			const review = async (action) => {
				setBusy(true); setError("");
				try {
					const patient = await memoryCall("review", { id: fact.id, version: fact.version, action, edit: editing ? edit : undefined });
					setPatient(patient); setEditing(false); setHistory(null);
				} catch (e) { setError(e.message); }
				finally { setBusy(false); }
			};
			const showHistory = async () => {
				if (history !== null) { setHistory(null); return; }
				try { setHistory(await memoryCall("history", { id: fact.id })); } catch (e) { setError(e.message); }
			};
			return h("article", { className: "care-memory-record" },
				h("div", { className: "care-memory-heading" }, h(Chip, { tone: ["已确认", "用户确认"].includes(fact.status) ? "tint" : "warn" }, fact.status), h("span", { className: "care-meta" }, `${fact.type} · ${fact.temporal}`)),
				h("div", { className: "care-memory-content" }, fact.content),
				h("div", { className: "care-meta" }, `${fact.source} · ${fact.recordedAt.slice(0, 10)}`),
				h("div", { className: "care-meta" }, `适用时间：${fact.validFrom || "起点未注明"} 至 ${fact.validTo || "终点未注明"}`),
				fact.supersedes && fact.status === "待确认" ? h("div", { className: "care-memory-conflict" }, `更正冲突：确认此报告将替代 ${fact.supersedes}，原记录保留在历史中。`) : null,
				fact.conflict ? h("div", { className: "care-memory-conflict" }, "此记录有待处理的更正冲突，请先核对待确认报告。") : null,
				h("blockquote", { className: "care-memory-quote" }, fact.sourceQuote),
				error ? h("div", { role: "alert", className: "care-memory-error" }, error) : null,
				h("div", { className: "care-memory-actions" },
					fact.status === "待确认" ? h(React.Fragment, null,
						h("button", { type: "button", className: "care-btn care-primary", disabled: busy, onClick: () => review("confirm") }, "确认此报告"),
						h("button", { type: "button", className: "care-btn", disabled: busy, onClick: () => review("reject") }, "情况不符")) : null,
					["已确认", "用户确认"].includes(fact.status) ? h(React.Fragment, null,
						h("button", { type: "button", className: "care-btn", disabled: busy, onClick: () => setEditing(!editing) }, editing ? "取消更正" : "更正记录"),
						h("button", { type: "button", className: "care-link care-muted", disabled: busy, onClick: () => review("retract") }, "撤回")) : null,
					h("button", { type: "button", className: "care-link", onClick: showHistory }, history === null ? "查看来源与版本" : "收起历史")),
				editing ? h("form", { className: "care-memory-edit", onSubmit: e => { e.preventDefault(); review("correct"); } },
					h("label", null, "记录内容", h("textarea", { "aria-label": "记录内容", required: true, maxLength: 2000, value: edit.content, onChange: e => setEdit({ ...edit, content: e.target.value }) })),
					h("label", null, "类别", h("input", { required: true, maxLength: 40, value: edit.type, onChange: e => setEdit({ ...edit, type: e.target.value }) })),
					h("div", { className: "care-memory-actions" },
						h("label", null, "开始日期", h("input", { maxLength: 10, placeholder: "年、年月或 YYYY-MM-DD", value: edit.validFrom, onChange: e => setEdit({ ...edit, validFrom: e.target.value }) })),
						h("label", null, "结束日期", h("input", { maxLength: 10, placeholder: "年、年月或 YYYY-MM-DD", value: edit.validTo, onChange: e => setEdit({ ...edit, validTo: e.target.value }) }))),
					h("div", { className: "care-meta" }, "保存后记为用户确认的报告，原版本可追溯。确认报告不代表医学核验。"),
					h("div", { className: "care-memory-actions" }, h("button", { className: "care-btn care-primary", disabled: busy }, busy ? "保存中…" : "保存更正"),
						h("button", { type: "button", className: "care-btn", disabled: busy, onClick: () => review("retract") }, "撤回此记录"))) : null,
				history === null ? null : h("div", { className: "care-memory-history" }, history.map((v, i) => h("div", { key: v.version },
					h("strong", null, `${i === 0 ? "当前版本" : "历史版本"} · ${v.status}`),
					h("div", null, v.content), h("div", { className: "care-meta" }, `${v.recordedAt} · ${v.source}`),
					h("div", { className: "care-meta" }, `原话：${v.origin.quote}`),
					h("div", { className: "care-meta" }, v.origin.session_id ? `会话 ${v.origin.session_id} · 事件 ${v.origin.seq ?? "尚未提交"}` : `导入或人工更正 · ${v.sourceId}`)))));
		}
		function PatientManager({ patient }) {
			const care = useCare();
			const empty = { displayName: "", sex: "未填写", age: "", birthDate: "", relationship: "" };
			const [form, setForm] = useState(care.createForm ? "create" : null);
			const [draft, setDraft] = useState(empty);
			const [busy, setBusy] = useState(false);
			const [error, setError] = useState("");
			const [notice, setNotice] = useState("");
			useEffect(() => { if (care.createForm) { setForm("create"); setDraft(empty); setCare({ createForm: false }); } }, [care.createForm]);
			const begin = mode => { setForm(mode); setError(""); setDraft(mode === "create" ? empty : { displayName: patient.displayName, sex: patient.sex || "未填写", age: patient.age ?? "", birthDate: patient.birthDate || "", relationship: patient.relationship || "" }); };
			const save = async e => {
				e.preventDefault(); setBusy(true); setError("");
				try {
					const creating = form === "create";
					const data = { ...draft, age: draft.age === "" || draft.birthDate ? undefined : Number(draft.age) };
					const result = await memoryCall(creating ? "createPatient" : "updatePatient", { patient: data, ...(form === "edit" ? { version: patient.profileVersion } : {}) });
					setForm(null);
					if (creating && result.createdPatient?.id) {
						await careRuntime.switchElder(result.createdPatient.id);
						setNotice(`已创建并切换到 ${result.createdPatient.displayName} 的独立档案与会话。`);
					} else {
						setPatient(result);
						setNotice(result.notice || "基本资料已保存。");
					}
				} catch (e) { setError(e.message); } finally { setBusy(false); }
			};
			const field = (key, label, props = {}) => h("label", null, label, h("input", { ...props, "aria-label": label, value: draft[key], onChange: e => setDraft({ ...draft, [key]: e.target.value }) }));
			return h("section", { className: "care-panel care-patient-manager" },
				h("div", { className: "care-row" }, h("h2", { className: "care-panel-title" }, "老人档案"), patient.isDemo ? h(Chip, { tone: "warn" }, "演示档案") : h(Chip, null, "个人档案")),
				h("div", { className: "care-memory-actions" },
					h("button", { type: "button", className: "care-btn", onClick: () => begin("edit"), disabled: busy }, "编辑基本资料")),
				h("div", { className: "care-meta" }, `当前共 ${care.roster.length} 份老人档案。每位老人的档案、工作台与对话记录相互独立，可随时切换。`),
				patient.isDemo ? h("div", { className: "care-memory-conflict" }, "这是虚构示例。给实际老人使用时，请新增个人档案；新档案不会带入示例中的疾病、药物或过敏信息。") : null,
				h("div", { className: "care-meta" }, [patient.birthDate ? `出生日期：${patient.birthDate}` : "", patient.relationship ? `照护关系：${patient.relationship}` : ""].filter(Boolean).join(" · ")),
				notice ? h("div", { role: "status", className: "care-box" }, notice) : null,
				error ? h("div", { role: "alert", className: "care-memory-error" }, error) : null,
				form ? h("form", { className: "care-memory-edit", onSubmit: save },
					h("h3", { className: "care-h" }, form === "create" ? "创建个人档案" : "编辑基本资料"),
					h("div", { className: "care-profile-fields" }, field("displayName", "姓名或称呼", { required: true, maxLength: 60, placeholder: "可使用称呼或化名" }),
						field("birthDate", "出生日期（选填）", { type: "date" }),
						field("age", "年龄（选填）", { type: "number", min: 0, max: 130, disabled: !!draft.birthDate, placeholder: "不知道可以留空" }),
						h("label", null, "性别", h("select", { "aria-label": "性别", value: draft.sex, onChange: e => setDraft({ ...draft, sex: e.target.value }) }, ["未填写", "男", "女", "其他"].map(t => h("option", { key: t }, t)))),
						field("relationship", "照护关系（选填）", { maxLength: 40, placeholder: "如：本人、配偶、子女、照护人员" })),
					h("div", { className: "care-meta" }, "只填写已知信息；提供出生日期后，年龄自动计算。病史、药单和监测可在下方逐条录入。"),
					h("div", { className: "care-memory-actions" }, h("button", { className: "care-btn care-primary", disabled: busy }, busy ? "保存中…" : form === "create" ? "创建档案" : "保存基本资料"),
						h("button", { type: "button", className: "care-btn", disabled: busy, onClick: () => setForm(null) }, "取消"))) : null);
		}
		function AddRecordForm({ patient }) {
			const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState("");
			const [draft, setDraft] = useState({ type: "疾病", content: "", source: "", validFrom: "", validTo: "" });
			const save = async e => {
				e.preventDefault(); setBusy(true); setError("");
				try { setPatient(await memoryCall("addRecord", { record: draft })); setDraft({ ...draft, content: "", source: "" }); setOpen(false); }
				catch (e) { setError(e.message); } finally { setBusy(false); }
			};
			const input = (key, label, props = {}) => h("label", null, label, h("input", { ...props, "aria-label": label, value: draft[key], onChange: e => setDraft({ ...draft, [key]: e.target.value }) }));
			return h("section", { className: "care-panel" }, h("div", { className: "care-row" }, h("h2", { className: "care-panel-title" }, "录入老人实际情况"), h("button", { type: "button", className: "care-btn", onClick: () => setOpen(!open) }, open ? "收起录入" : "录入记录")),
				h("div", { className: "care-meta" }, patient.facts.length ? "可继续添加疾病、药单、过敏、监测、就诊和照护需求，类别可自行填写。" : "档案还没有健康记录。请按实际情况录入；没有填写不等于没有疾病、过敏或用药。"),
				error ? h("div", { role: "alert", className: "care-memory-error" }, error) : null,
				open ? h("form", { className: "care-memory-edit", onSubmit: save },
					input("type", "记录类别", { required: true, maxLength: 40, list: "care-record-types" }),
					h("datalist", { id: "care-record-types" }, ["疾病", "用药", "过敏", "监测", "症状", "就诊", "生活方式", "照护需求"].map(t => h("option", { key: t, value: t }))),
					h("label", null, "记录内容", h("textarea", { "aria-label": "记录内容", required: true, maxLength: 2000, value: draft.content, placeholder: "按原始记录填写。用药可写药名、规格、实际剂量和频次；监测可写数值、单位、测量日期。未知信息不要推测。", onChange: e => setDraft({ ...draft, content: e.target.value }) })),
					input("source", "来源说明", { required: true, maxLength: 300, placeholder: "如：家属口述、某次门诊病历、某日期的药单、家庭测量记录" }),
					h("div", { className: "care-profile-fields" }, input("validFrom", "发生或开始日期（选填）", { type: "date" }), input("validTo", "结束日期（选填）", { type: "date" })),
					h("div", { className: "care-meta" }, "保存表示您已核对这条报告，记录为用户确认，并保留来源；不等于系统已完成医学核验。单次监测或症状事件可将开始、结束填为同一天。"),
					h("button", { className: "care-btn care-primary", disabled: busy }, busy ? "保存中…" : "保存记录")) : null);
		}
		function ProfilePage({ patient, background, onClose, onCreate }) {
			const care = useCare();
			const [type, setType] = useState("全部");
			const [query, setQuery] = useState("");
			const [result, setResult] = useState(null);
			const [error, setError] = useState("");
			const facts = patient?.facts ?? [];
			const pending = facts.filter(f => f.status === "待确认");
			const types = ["全部", ...new Set(facts.map(f => f.type))];
			const shown = facts.filter(f => f.status !== "待确认" && (type === "全部" || f.type === type) && (!query || f.content.includes(query)));
			const search = async e => {
				e.preventDefault(); setError("");
				try { setResult(await memoryCall("search", { query })); } catch (e) { setError(e.message); }
			};
			return h("div", { className: "care-profile", style: { background }, role: "region", "aria-label": "老人档案与上下文记忆" },
				h("header", { className: "care-profile-head" },
					h("button", { type: "button", className: "care-btn", onClick: onClose }, h(Icon, { name: "back", size: 16 }), "返回今日照护"),
					h("div", null, h("h1", { className: "care-profile-title" }, `${shortName(patient)} 的档案`),
						h("div", { className: "care-meta" }, `${patientMeta(patient)} · 版本 ${patient?.revision ?? "—"} · 跨会话保存`)),
					h("button", { type: "button", className: "care-btn", onClick: refreshMemory }, "刷新记忆")),
				h("div", { className: "care-profile-body" },
					h("main", { className: "care-profile-main" },
						care.memoryError || error ? h("div", { role: "alert", className: "care-memory-error" }, care.memoryError || error) : null,
						patient ? h(PatientManager, { key: patient.id, patient }) : null,
						patient ? h(AddRecordForm, { key: "record:" + patient.id, patient }) : null,
						h("section", { className: "care-pending" },
							h("h2", { className: "care-panel-title" }, `待确认报告（${pending.length}）`),
							h("div", { className: "care-pending-note" }, "请核对原话。确认只表示您认可这条报告，不代表医生确诊。更正冲突确认后才会替代原记录。"),
							pending.length ? pending.map(f => h(MemoryRecord, { key: f.id + f.version, fact: f })) : h("div", { className: "care-meta" }, "暂无待确认报告。新报告会在照护对话后出现在这里。")),
						h("form", { className: "care-memory-search", onSubmit: search },
							h("input", { type: "search", "aria-label": "搜索跨会话记忆", placeholder: "搜索记录和历史原话，例如：头晕", maxLength: 200, value: query, onChange: e => { setQuery(e.target.value); setResult(null); } }),
							h("button", { className: "care-btn" }, "检索历史原话")),
						result === null ? null : h("section", { className: "care-panel" }, h("h2", { className: "care-panel-title" }, `历史原话（${result.sources.length}）`),
							result.sources.length ? result.sources.map(source => h("div", { key: source.id }, h("div", null, source.quote), h("div", { className: "care-meta" }, `${source.recorded_at.slice(0, 10)} · 会话 ${source.session_id} · 事件 ${source.seq ?? "待提交"}`))) : h("div", { className: "care-meta" }, "没有找到匹配原话。")),
						h("div", { className: "care-tabs", role: "tablist", "aria-label": "记忆分类" }, types.map(name => h("button", { key: name, type: "button", role: "tab", "aria-selected": name === type, className: `care-tab${name === type ? " care-tab-on" : ""}`, onClick: () => setType(name) }, name))),
						shown.length ? shown.map(f => h(MemoryRecord, { key: f.id + f.version, fact: f })) : h("div", { className: "care-panel care-meta" }, "没有匹配的记录。")),
					h("aside", { className: "care-profile-side" },
						patient ? h(PatientCard, { patient, onCreate }) : null,
						h("section", { className: "care-panel" }, h("h2", { className: "care-panel-title" }, "记忆概览"),
							h("div", null, `${facts.filter(f => ["已确认", "用户确认"].includes(f.status) && f.temporal === "当前适用").length} 条当前记录 · ${pending.length} 条待确认`),
							h("div", { className: "care-meta" }, "保留来源与每次变更。旧记录、未生效记录和未确认报告单独标记。未注明有效期不能说明症状近期仍在发生。")),
						h("section", { className: "care-panel" }, h("h2", { className: "care-panel-title" }, "在用药物记录"), factsOfType(patient, "用药").map(f => h(FactRow, { key: f.id, fact: f }))),
						h("section", { className: "care-panel" }, h("h2", { className: "care-panel-title" }, "使用提示"), h("div", { className: "care-meta" }, "家属确认和医学核验分别处理。出现急症时先就医，无需等待记忆确认。每位老人的对话记录与记忆独立保存，医学资料目前仍为演示摘要。")))));
		}

		function CareSidebarEntry({ wide }) {
			const care = useCare();
			if (care.active) return null;
			return h("button", {
				type: "button",
				className: `care-footer-entry${wide ? "" : " care-footer-entry-rail"}`,
				title: "养老照护助手",
				"aria-label": "进入养老照护助手",
				onClick: () => careRuntime.enter(snapshot.sessionId)
			}, h(CareMark, { size: 18 }), wide ? h("span", null, "养老照护助手") : null);
		}

		// ── 输入框上方的插槽组件：照护模式的总开关 ─────────────────────────────────
		/** 向上找到第一个有实色背景的元素，给盖在对话区上的档案页用。 */
		function solidBackground(element) {
			for (let el = element; el !== null; el = el.parentElement) {
				const color = getComputedStyle(el).backgroundColor;
				if (color !== "" && color !== "transparent" && !/rgba\(.*,\s*0\)$/.test(color)) return color;
			}
			return "Canvas";
		}
		function CareDock({ sessionId, useSessions, useSession, useChat, fill, enter, leave }) {
			const preset = presetOf(useSessions, sessionId);
			const blank = useSession((s) => s.blank === true && !s.running && !s.promptAttempted);
			const care = useCare();
			const anchor = useRef(null);
			const [host, setHost] = useState(null); // 对话区根元素：右侧栏和档案页挂在这里
			const [navHost, setNavHost] = useState(null); // 插在 dsh 左侧栏里的容器：照护对象和导航挂在这里
			const [layout, setLayout] = useState({ top: 0, wide: false, background: "Canvas" });
			const savedMode = readSavedActive();
			const isCare = care.active || (savedMode === null && preset === PRESET);
			const raw = useChat((s) => isCare && preset === PRESET ? answerRaw(s, undefined) : "");
			const used = useChat((s) => isCare && preset === PRESET ? participantsKey(s) : "");
			const answer = useMemo(() => parseAnswer(raw), [raw]);
			const participants = useMemo(() => used === "" ? [] : used.split(","), [used]);
			const boundPatientId = care.sessionMap?.[sessionId] || care.activePatientId;
			const patient = (boundPatientId && care.patients[boundPatientId]) || (care.activePatientId && care.patients[care.activePatientId]) || undefined;

			// 初次遇到历史照护会话且尚未记录退出偏好时，自动激活持久照护模式。
			useEffect(() => {
				if (savedMode === null && preset === PRESET && !care.active) {
					writeSavedActive(true);
					setCare({ active: true, sessionId });
				}
			}, [savedMode, preset, care.active, sessionId]);

			useEffect(() => {
				if (!isCare) {
					if (preset && preset !== PRESET) writeLastNormal(sessionId);
					return undefined;
				}
				if (preset !== PRESET) return undefined;
				const changedSession = snapshot.sessionId !== sessionId;
				if (changedSession) {
					setCare({
						sessionId,
						memoryError: "",
						createForm: false,
						page: snapshot.page === "chat" ? "chat" : (blank ? "today" : snapshot.page)
					});
				}
				refreshMemory(sessionId);
				const timer = setInterval(() => refreshMemory(sessionId), 5000);
				return () => clearInterval(timer);
			}, [isCare, preset, sessionId, raw]);

			// 进入/离开照护模式：只在显式退出时移除 <body> 照护标记，切换会话或新建对话不退出。
			useEffect(() => {
				if (!isCare) return undefined;
				document.body.dataset.care = sessionId || "active";
				return () => {
					if (!snapshot.active && readSavedActive() !== true) {
						delete document.body.dataset.care;
						delete document.body.dataset.careWide;
						delete document.body.dataset.carePage;
						document.body.style.removeProperty("--care-col");
					}
				};
			}, [isCare, sessionId]);
			useEffect(() => { if (isCare) document.body.dataset.carePage = care.page; }, [isCare, care.page]);

			// 找到对话区根元素，量出页头高度和可用宽度。类名带哈希前缀，所以按后缀匹配。
			useLayoutEffect(() => {
				if (!isCare) return undefined;
				const scroller = anchor.current?.closest('[class*="_scrollBody"]') ?? null;
				const root = scroller?.parentElement ?? null;
				setHost(root);
				if (root === null || scroller === null) return undefined;
				const measure = () => {
					const wide = root.clientWidth >= WIDE_MIN;
					if (wide) document.body.dataset.careWide = "1";
					else delete document.body.dataset.careWide;
					const inputCard = root.querySelector('[class*="_composerStack"] [class*="_card"]');
					if (inputCard !== null && inputCard.offsetWidth > 0) document.body.style.setProperty("--care-col", `${inputCard.offsetWidth}px`);
					setLayout({ top: Math.max(scroller.offsetTop, 48), wide, background: solidBackground(root) });
				};
				measure();
				const observer = new ResizeObserver(measure);
				observer.observe(root);
				return () => observer.disconnect();
			}, [isCare, sessionId]);

			// 在 dsh 左侧栏的标志行下面插一个容器，放照护对象、工作台导航与当前老人独立会话列表。
			useLayoutEffect(() => {
				if (!isCare) return undefined;
				const logoRow = document.querySelector('[class*="_sidebarCol"] [class*="_logoRow"]');
				if (logoRow === null) return undefined;
				let element = logoRow.parentElement?.querySelector(":scope > .care-nav-host") ?? null;
				const created = element === null;
				if (created) {
					element = document.createElement("div");
					element.className = "care-nav-host";
					logoRow.insertAdjacentElement("afterend", element);
				}
				setNavHost(element);
				return () => {
					setNavHost(null);
					if (created && !snapshot.active && readSavedActive() !== true) element.remove();
				};
			}, [isCare]);

			if (!isCare) {
				if (!blank || preset === undefined) return null;
				return h("div", { className: "care-entry" },
					h("button", { type: "button", className: "care-entry-btn", onClick: enter },
						h(CareMark, { size: 18 }), "养老照护助手", h("span", { className: "care-entry-hint" }, "查用药、看档案、问照护")));
			}
			const createPatient = () => setCare({ page: "profile", createForm: true });
			return h("div", { className: "care-dock", ref: anchor },
				blank ? h("div", { className: "care-hero" },
					h("div", { className: "care-hero-title" }, h(CareMark, { size: 34 }), h("span", null, "养老照护助手")),
					h("div", { className: "care-hero-sub" }, patient ? `当前照护对象：${shortName(patient)} · 今天想了解什么情况？` : "今天想了解老人的什么情况？")) : null,
				blank ? h("div", { className: "care-quick" },
					QUICK_QUESTIONS.map((q) => h("button", { key: q.label, type: "button", className: "care-quick-btn", onClick: () => fill(q.text) }, q.label))) : null,
				!layout.wide && care.page === "chat" && patient !== undefined ? h(PatientSwitcher, { key: patient.id, patient, compact: true, onCreate: createPatient }) : null,
				care.page === "chat" ? h("div", { className: "care-quick care-chat-bar" },
					h("button", { type: "button", className: "care-link", onClick: () => setCare({ page: "today" }) }, "← 返回今日照护"),
					h("button", { type: "button", className: "care-link", onClick: () => careRuntime.newCareChat() }, "＋ 新建对话")) : null,
				h("div", { className: "care-safety", style: { background: layout.background } }, "助手提供的是参考信息，不能代替医生诊断。出现急症请立即拨打 120。"),
				navHost !== null ? ReactDOM.createPortal(
					h(CareNav, {
						page: care.page,
						pending: patient?.pending?.length ?? 0,
						patient,
						sessionId,
						useSessions,
						onPage: (page) => setCare({ page }),
						onCreatePatient: createPatient,
						onLeave: leave
					}), navHost) : null,
				host !== null && layout.wide && care.page === "chat" ? ReactDOM.createPortal(
					h("div", { className: "care-side-wrap", style: { top: layout.top, width: SIDE_WIDTH } },
						h(CareSide, { patient, answer, participants, onCreatePatient: createPatient })), host) : null,
				host !== null && care.page !== "chat" ? ReactDOM.createPortal(
					h("div", { className: "care-work-overlay", style: { background: layout.background } }, patient
						? h(CareWorkspace, { key: patient.id + sessionId, patient, page: care.page, background: layout.background, onCreate: createPatient, onChat: () => setCare({ page: "chat" }) })
						: h("div", { className: "care-empty", role: "status" }, care.memoryError || "正在读取老人档案…", h("button", { type: "button", className: "care-btn", onClick: () => refreshMemory() }, "重新读取"))), host) : null);
		}

		// ── 样式：除入口按钮外，全部只在 body[data-care] 下生效 ─────────────────────
		const CSS = `
body{--care-accent:#1B5B78;--care-on-accent:#FFFFFF;--care-tint:#E4EEF3;--care-tint-text:#1B5B78;--care-surface:#FFFFFF;--care-border:#DDE3E8;--care-warn-bg:#FCEFD9;--care-warn-text:#6B3A06;--care-warn-border:#F1DDB8;--care-danger:#A8231A;--care-danger-bg:#FBE9E7;--care-danger-text:#7E1A13;--care-text:var(--dsw-alias-label-primary,#16202A);--care-muted:var(--dsw-alias-label-secondary,var(--dsw-alias-label-tertiary,#4E5B67))}
body[data-ds-dark-theme]{--care-accent:#8CCBE3;--care-on-accent:#0E2A36;--care-tint:#173A4A;--care-tint-text:#BFE3F1;--care-surface:#1F2428;--care-border:#3A4248;--care-warn-bg:#4A3410;--care-warn-text:#F5D9A8;--care-warn-border:#6B4E1C;--care-danger:#C0392F;--care-danger-bg:#4A1D19;--care-danger-text:#F6C9C4}
.care-mark{flex:none;display:block}
.care-entry{display:flex;padding:0 12px 8px}
.care-entry-btn{display:inline-flex;align-items:center;gap:8px;min-height:36px;padding:0 14px;border:1px solid var(--care-border);border-radius:999px;background:var(--care-surface);color:var(--care-text);font:inherit;font-size:14px;cursor:pointer}
.care-entry-btn:hover{border-color:var(--care-accent)}
.care-entry-hint{color:var(--care-muted);font-size:13px}
body[data-care]:not([data-ds-dark-theme]){--dsw-alias-button-info-fill:var(--care-accent)}
body[data-care] [class*="_composerHero"]>[class*="_root"]:first-child{display:none}
body[data-care] [class*="_composerStack"] [class*="_placeholder"]{font-size:0}
body[data-care] [class*="_composerStack"] [class*="_placeholder"]::before{content:"说说老人的情况，或直接提问。例如：我爸膝盖疼，能吃布洛芬吗？";font-size:14px}
body[data-care-wide] [class*="_mainPanel"] [class*="_scrollBody"]{padding-right:${SIDE_WIDTH}px;box-sizing:border-box}
.care-dock{display:contents;color:var(--care-text)}
.care-dock>*{width:min(var(--care-col,712px),calc(100% - 32px));align-self:center;margin:0 0 8px;box-sizing:border-box}
body[data-care] [class*="_sidebarCol"] [class*="_brandMark"]>*,body[data-care] [class*="_sidebarCol"] [class*="_brandName"]>*{display:none!important}
body[data-care] [class*="_sidebarCol"] [class*="_brandMark"]{width:24px;height:24px;background:center/contain no-repeat url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M12 21s-8-5.2-8-11.2A4.6 4.6 0 0 1 12 6.6a4.6 4.6 0 0 1 8 3.2C20 15.8 12 21 12 21z' fill='%231B5B78'/%3E%3Cpath d='M12 9.2v5.6M9.2 12h5.6' stroke='%23FFFFFF' stroke-width='1.8' stroke-linecap='round' fill='none'/%3E%3C/svg%3E")}
body[data-care][data-ds-dark-theme] [class*="_sidebarCol"] [class*="_brandMark"]{background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M12 21s-8-5.2-8-11.2A4.6 4.6 0 0 1 12 6.6a4.6 4.6 0 0 1 8 3.2C20 15.8 12 21 12 21z' fill='%238CCBE3'/%3E%3Cpath d='M12 9.2v5.6M9.2 12h5.6' stroke='%230E2A36' stroke-width='1.8' stroke-linecap='round' fill='none'/%3E%3C/svg%3E")}
body[data-care] [class*="_sidebarCol"] [class*="_brandName"]::after{content:"养老照护助手";font-size:17px;font-weight:700;line-height:24px;color:var(--care-text);white-space:nowrap}
body[data-care] [class*="_sidebarCol"] [class*="_root"]:not([class*="_collapsed"])>[class*="_newSession"],body[data-care] [class*="_sidebarCol"] [class*="_panelList"],body[data-care] [class*="_sidebarCol"] [class*="_regionArea"]{display:none!important}
.care-nav-host{display:none}
[class*="_logoRow"]:has([class*="_wide"])+.care-nav-host{display:flex;flex:1;min-height:0;flex-direction:column;overflow:hidden}
.care-sidebar{display:flex;flex-direction:column;flex:1;min-height:0;gap:6px;padding:4px 4px 8px;color:var(--care-text);font-size:14px;overflow:hidden}
.care-sidebar-elder{padding:6px 8px;border:1px solid var(--care-border);border-radius:12px;background:var(--care-surface)}
.care-sidebar-elder-head{display:flex;align-items:center;gap:8px;min-width:0}
.care-sidebar-elder-select{flex:1;min-width:0;padding:5px 6px;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--care-text);font:inherit;font-size:14px;font-weight:700;cursor:pointer}
.care-sidebar-elder-select:hover,.care-sidebar-elder-select:focus-visible{border-color:var(--care-border);background:var(--care-tint);outline:none}
.care-sidebar-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:1px solid var(--care-border);border-radius:8px;background:var(--care-surface);color:var(--care-text);cursor:pointer;flex:none}
.care-sidebar-icon-btn:hover{border-color:var(--care-accent);color:var(--care-accent)}
.care-nav{display:flex;flex-direction:column;gap:2px;padding:2px 2px 4px;color:var(--care-text);font-size:14px;flex:none}
.care-nav-label{padding:0 8px;font-size:12px;color:var(--care-muted);font-weight:600}
.care-nav-patient{display:flex;align-items:center;gap:10px;margin-bottom:6px;padding:8px 10px;border:1.5px solid var(--care-accent);border-radius:12px;background:var(--care-tint)}
.care-nav-item{display:flex;align-items:center;gap:10px;min-height:36px;padding:0 10px;border:none;border-radius:10px;background:none;color:var(--care-text);font:inherit;font-size:14px;text-align:left;cursor:pointer}
.care-nav-item:hover{background:var(--care-tint)}
.care-nav-item .care-chip{margin-left:auto}
.care-nav-on{background:var(--care-tint);color:var(--care-tint-text);font-weight:700}
.care-nav-item:focus-visible{outline:2px solid var(--care-accent);outline-offset:2px}
.care-chat-section{display:flex;flex-direction:column;flex:1;min-height:0;padding-top:8px;border-top:1px solid var(--care-border);overflow:hidden}
.care-chat-head{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:0 4px 6px;flex:none}
.care-new-chat-btn{display:inline-flex;align-items:center;gap:4px;min-height:28px;padding:0 10px;border:1px solid var(--care-accent);border-radius:999px;background:var(--care-tint);color:var(--care-tint-text);font:inherit;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap}
.care-new-chat-btn:hover:not(:disabled){background:var(--care-accent);color:var(--care-on-accent)}
.care-chat-list{display:flex;flex-direction:column;gap:2px;flex:1;min-height:0;overflow-y:auto;padding:0 2px 6px}
.care-chat-empty{padding:14px 10px;text-align:center;font-size:12px}
.care-chat-row{display:flex;align-items:center;gap:2px;min-height:34px;padding:0 4px 0 0;border-radius:9px}
.care-chat-row:hover{background:var(--care-tint)}
.care-chat-row-current{background:color-mix(in srgb,var(--care-tint) 55%,transparent)}
.care-chat-row-on{background:var(--care-tint);color:var(--care-tint-text);font-weight:600}
.care-chat-open{display:flex;align-items:center;gap:8px;flex:1;min-width:0;min-height:34px;padding:0 8px;border:none;background:none;color:inherit;font:inherit;font-size:13px;text-align:left;cursor:pointer}
.care-chat-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.care-chat-archive{display:none;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:none;border-radius:6px;background:none;color:var(--care-muted);cursor:pointer;flex:none}
.care-chat-row:hover .care-chat-archive,.care-chat-row:focus-within .care-chat-archive{display:inline-flex}
.care-chat-archive:hover{color:var(--care-danger);background:var(--care-surface)}
.care-sidebar-foot{flex:none;padding:8px 2px 0;border-top:1px solid var(--care-border)}
.care-exit-btn{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;min-height:36px;padding:0 12px;border:1px solid var(--care-border);border-radius:10px;background:var(--care-surface);color:var(--care-text);font:inherit;font-size:13px;font-weight:600;cursor:pointer}
.care-exit-btn:hover{border-color:var(--care-accent);color:var(--care-accent)}
.care-footer-entry{display:flex;align-items:center;gap:8px;width:100%;min-height:36px;margin:0 0 4px;padding:0 12px;border:1px solid var(--care-border);border-radius:10px;background:var(--care-surface);color:var(--care-text);font:inherit;font-size:13px;font-weight:600;cursor:pointer}
.care-footer-entry:hover{border-color:var(--care-accent);color:var(--care-accent)}
.care-footer-entry-rail{width:36px;height:36px;padding:0;justify-content:center}
.care-chat-bar{justify-content:space-between}
.care-hero{order:-1;display:flex;flex-direction:column;align-items:center;gap:8px;margin-bottom:16px}
.care-hero-title{display:flex;align-items:center;gap:10px;font-size:26px;font-weight:700}
.care-hero-sub{font-size:16px;color:var(--care-muted)}
.care-hero-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:8px 16px;margin-top:4px}
.care-patient-chip{display:inline-flex;align-items:center;gap:8px;min-height:36px;padding:0 14px 0 4px;border:1px solid var(--care-border);border-radius:999px;background:var(--care-surface);color:var(--care-text);font:inherit;font-size:14px;cursor:pointer;align-self:flex-start}
.care-patient-chip:hover{border-color:var(--care-accent)}
.care-avatar{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;border-radius:50%;background:var(--care-accent);color:var(--care-on-accent);font-weight:700;flex:none}
.care-avatar-sm{width:28px;height:28px;font-size:13px}
.care-avatar-lg{width:52px;height:52px;font-size:20px}
.care-quick{display:flex;flex-wrap:wrap;gap:8px}
.care-quick-btn,.care-option{min-height:36px;padding:0 14px;border:1px solid var(--care-border);border-radius:999px;background:var(--care-surface);color:var(--care-text);font:inherit;font-size:14px;cursor:pointer}
.care-quick-btn:hover,.care-option:hover:not(:disabled){border-color:var(--care-accent);color:var(--care-accent)}
.care-option:disabled{opacity:.55;cursor:default}
.care-dock button:focus-visible,.care-card button:focus-visible,.care-card a:focus-visible,.care-side button:focus-visible,.care-profile button:focus-visible,.care-entry-btn:focus-visible{outline:2px solid var(--care-accent);outline-offset:2px}
.care-safety{font-size:12px;line-height:18px;color:var(--care-muted);padding:4px 8px;border-radius:6px}
.care-meta{font-size:13px;line-height:1.45;color:var(--care-muted)}
.care-link{display:inline-flex;align-items:center;gap:4px;padding:4px 0;border:none;background:none;color:var(--care-accent);font:inherit;font-size:14px;cursor:pointer;text-decoration:underline}
.care-accent-text{color:var(--care-accent)}
.care-strong{font-weight:500}
.care-chip{display:inline-block;padding:1px 8px;border-radius:6px;font-size:12px;line-height:18px;white-space:nowrap}
.care-chip-tint{background:var(--care-tint);color:var(--care-tint-text)}
.care-chip-warn{background:var(--care-warn-bg);color:var(--care-warn-text)}
.care-ref{display:inline-block;margin-left:6px;padding:0 7px;border-radius:6px;background:var(--care-tint);color:var(--care-tint-text);font-size:12px;line-height:18px;white-space:nowrap}
.care-icon{flex:none}
.care-tool-row{display:flex;align-items:center;gap:6px;padding:4px 0;font-size:13px;color:var(--care-muted)}
.care-card{margin:12px 0 4px;border:1px solid var(--care-border);border-radius:14px;background:var(--care-surface);color:var(--care-text);overflow:hidden;font-size:15px;line-height:1.6}
.care-direct{margin:12px 0 4px;color:var(--care-text);font-size:15px;line-height:1.7;overflow-wrap:anywhere}
.care-direct p{margin:0 0 10px}
.care-direct .care-follow{margin-top:12px}
.care-verdict{display:flex;flex-wrap:wrap;align-items:flex-start;gap:12px;padding:14px 18px;background:var(--care-tint);color:var(--care-tint-text)}
.care-verdict>.care-icon{margin-top:3px}
.care-verdict-text{flex:1 1 240px;min-width:0}
.care-headline{font-size:18px;font-weight:700;line-height:1.4}
.care-summary{font-size:15px}
.care-level-caution .care-verdict{background:var(--care-warn-bg);color:var(--care-warn-text)}
.care-level-emergency{border:2px solid var(--care-danger)}
.care-level-emergency .care-verdict{background:var(--care-danger);color:#FFFFFF;align-items:center}
.care-level-emergency .care-headline{font-size:22px}
.care-call{display:inline-flex;align-items:center;gap:8px;min-height:48px;padding:0 22px;border-radius:12px;background:#FFFFFF;color:#A8231A;font-size:18px;font-weight:700;text-decoration:none}
.care-card-body{display:flex;flex-direction:column;gap:14px;padding:16px 18px}
.care-card-body:empty{display:none}
.care-h{margin:0 0 6px;font-size:15px;font-weight:700}
.care-list{margin:0;padding-left:20px;display:flex;flex-direction:column;gap:6px}
.care-box{padding:12px 14px;border-radius:10px;background:var(--care-tint);color:var(--care-text)}
.care-box-danger{background:var(--care-danger-bg);color:var(--care-danger-text);font-weight:700}
.care-box-line+.care-box-line{margin-top:4px}
.care-muted{font-size:14px;color:var(--care-muted)}
.care-follow{padding-top:14px;border-top:1px solid var(--care-border)}
.care-follow-q{font-weight:700;margin-bottom:10px}
.care-options{display:flex;flex-wrap:wrap;gap:8px}
.care-option{min-height:40px;border-radius:10px}
.care-evidence{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border:1px solid var(--care-border);border-radius:10px}
.care-evidence+.care-evidence{margin-top:8px}
.care-evidence-head{display:flex;align-items:baseline;gap:8px}
.care-evidence-head .care-ref{margin-left:0}
.care-evidence-title{font-weight:500;font-size:14px}
.care-quote{font-size:13px;line-height:1.55}
body[data-care-wide] .care-inline-evidence{display:none}
.care-side-wrap{position:absolute;right:0;bottom:0;overflow-y:auto;box-sizing:border-box;padding:12px 16px 16px 0}
.care-side{display:flex;flex-direction:column;gap:12px;color:var(--care-text);font-size:14px;line-height:1.5}
.care-panel{display:flex;flex-direction:column;gap:8px;padding:14px;border:1px solid var(--care-border);border-radius:14px;background:var(--care-surface)}
.care-panel-title{margin:0;font-size:15px;font-weight:700}
.care-patient{display:flex;align-items:center;gap:10px}
.care-patient-name{font-weight:700;font-size:15px}
.care-fact{display:flex;align-items:flex-start;gap:8px}
.care-fact-text{min-width:0}
.care-row{display:flex;justify-content:space-between;gap:8px}
.care-rule{display:flex;gap:8px;font-weight:400;font-size:13px}
.care-rule-name{font-weight:700;font-size:14px}
.care-profile{position:absolute;inset:0;z-index:20;overflow-y:auto;color:var(--care-text);font-size:14px;line-height:1.55}
.care-profile-head{display:flex;flex-wrap:wrap;align-items:center;gap:12px 16px;padding:16px 24px;border-bottom:1px solid var(--care-border)}
.care-profile-title{margin:0;font-size:20px;font-weight:700}
.care-btn{display:inline-flex;align-items:center;gap:6px;min-height:40px;padding:0 14px;border:1px solid var(--care-border);border-radius:10px;background:var(--care-surface);color:var(--care-text);font:inherit;font-size:14px;cursor:pointer}
.care-btn:hover{border-color:var(--care-accent)}
.care-profile-body{display:flex;flex-wrap:wrap;align-items:flex-start;gap:20px;padding:20px 24px}
.care-profile-main{flex:999 1 520px;min-width:0;display:flex;flex-direction:column;gap:16px}
.care-profile-side{flex:1 1 260px;min-width:0;display:flex;flex-direction:column;gap:12px}
.care-pending{display:flex;flex-direction:column;gap:8px;padding:14px 16px;border:1px solid var(--care-warn-border);border-radius:14px;background:var(--care-warn-bg);color:var(--care-warn-text)}
.care-pending-note{font-size:13px}
.care-pending-item{padding:10px 12px;border-radius:10px;background:var(--care-surface);color:var(--care-text)}
.care-tabs{display:flex;flex-wrap:wrap;gap:8px}
.care-tab{min-height:40px;padding:0 16px;border:1px solid var(--care-border);border-radius:999px;background:var(--care-surface);color:var(--care-text);font:inherit;font-size:14px;cursor:pointer}
.care-tab-on{border-color:var(--care-accent);background:var(--care-accent);color:var(--care-on-accent)}
.care-table-wrap{overflow-x:auto;border:1px solid var(--care-border);border-radius:14px;background:var(--care-surface)}
.care-table{width:100%;min-width:680px;border-collapse:collapse;font-size:14px}
.care-table th{padding:10px 14px;text-align:left;font-weight:500;color:var(--care-muted);background:var(--care-tint);white-space:nowrap}
.care-table td:first-child,.care-table td:nth-child(3),.care-table td:nth-child(5){white-space:nowrap}
.care-table td{padding:12px 14px;border-top:1px solid var(--care-border);vertical-align:top}
.care-drug+.care-drug{padding-top:8px;border-top:1px solid var(--care-border)}
.care-drug-name{font-size:16px;font-weight:700}
.care-memory-record{padding:16px;border:1px solid var(--care-border);border-radius:12px;background:var(--care-surface);color:var(--care-text);overflow-wrap:anywhere}
.care-memory-heading,.care-memory-actions,.care-memory-search{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.care-memory-content{font-size:16px;font-weight:600;margin:8px 0}
.care-memory-quote{margin:10px 0;padding:8px 12px;border-left:3px solid var(--care-accent);background:var(--care-tint);font-size:13px;white-space:pre-wrap}
.care-memory-actions{margin-top:10px}
.care-primary{background:var(--care-accent);color:var(--care-on-accent)}
.care-btn:disabled{opacity:.55;cursor:wait}
.care-memory-search input{flex:1;min-width:180px}
.care-memory-edit{display:flex;flex-direction:column;gap:12px;margin-top:14px;padding-top:14px;border-top:1px solid var(--care-border)}
.care-memory-edit label{display:flex;flex-direction:column;gap:4px}
.care-memory-edit textarea{min-height:80px;resize:vertical}
.care-memory-edit input,.care-memory-edit textarea,.care-memory-search input{box-sizing:border-box;padding:10px;border:1px solid var(--care-border);border-radius:8px;background:var(--care-surface);color:var(--care-text);font:inherit}
.care-memory-error,.care-memory-conflict{padding:10px;border-radius:8px;background:var(--care-warn-bg);color:var(--care-warn-text);margin:8px 0}
.care-memory-history{display:flex;flex-direction:column;gap:14px;border-top:1px solid var(--care-border);margin-top:12px;padding-top:12px;font-size:13px}
.care-memory-record:focus-within{border-color:var(--care-accent)}
.care-profile-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}
.care-patient-select{display:flex;flex-direction:column;gap:5px;min-width:180px;flex:1}
.care-patient-select select,.care-memory-edit select{padding:10px;border:1px solid var(--care-border);border-radius:8px;background:var(--care-surface);color:var(--care-text);font:inherit;min-width:0}
.care-patient-switcher{display:flex;flex-direction:column;gap:10px}
.care-patient-switcher .care-patient-select{min-width:0;font-size:13px;color:var(--care-muted)}
.care-patient-switcher select{width:100%;box-sizing:border-box;color:var(--care-text)}
.care-patient-switcher select:disabled{opacity:.65;cursor:not-allowed}
.care-patient-switcher select:focus-visible{outline:2px solid var(--care-accent);outline-offset:2px}
.care-patient-switcher>.care-btn{justify-content:center}
.care-patient-switcher-inline{flex-direction:row;flex-wrap:wrap;align-items:flex-end;padding:12px;border:1px solid var(--care-border);border-radius:12px;background:var(--care-surface)}
.care-patient-switcher-inline .care-patient-select{flex:1 1 180px}
.care-patient-switcher-inline .care-switch-note{flex-basis:100%}
.care-profile-fields input{width:100%;min-width:0}
.care-patient-manager .care-row{align-items:center}
.care-memory-edit textarea{width:100%}
.care-nav-return{padding:12px 10px 0;font-size:12px;text-decoration:none}
body[data-care] nav[aria-label="全局面板"]{display:none}
.care-save-notice{display:flex;align-items:center;gap:8px;padding:10px 14px;border-radius:10px;background:var(--care-tint);color:var(--care-tint-text);font-size:13px}
body[data-care-page]:not([data-care-page="chat"]) [class*="_mainPanel"] [class*="_scrollBody"]{visibility:hidden;padding-right:0}
body[data-care-page]:not([data-care-page="chat"]) [class*="_mainPanel"] header[class*="_header"]{display:none}
.care-work-overlay{position:absolute;inset:0;z-index:20;overflow:auto;color:var(--care-text);background:var(--care-surface);overscroll-behavior:contain}
.care-work{min-height:100%;box-sizing:border-box;padding:30px 32px 40px;background:linear-gradient(135deg,var(--care-tint) -160%,var(--care-surface) 65%);font-size:14px;line-height:1.55;container-type:inline-size;container-name:carework}
.care-work-head{display:flex;align-items:center;justify-content:space-between;gap:20px;max-width:1540px;margin:0 auto 26px}
.care-eyebrow{font-size:12px;letter-spacing:.08em;color:var(--care-accent);font-weight:600}
.care-work-head h1{font-size:28px;line-height:1.35;margin:4px 0 5px;letter-spacing:-.02em}
.care-work-head p{margin:0;color:var(--care-muted)}
.care-work-head-actions{display:flex;align-items:flex-end;gap:8px;flex-wrap:wrap}
.care-work-head-actions label,.care-record-filters label{display:flex;align-items:center;gap:8px;color:var(--care-muted);font-size:13px}
.care-work-head-actions label{flex-direction:column;align-items:flex-start;gap:4px}
.care-work input:not([type="checkbox"]),.care-work select{box-sizing:border-box;padding:9px 10px;border:1px solid var(--care-border);border-radius:9px;background:var(--care-surface);color:var(--care-text);font:inherit;min-width:0;min-height:40px}
.care-work input[type="checkbox"]{accent-color:var(--care-accent);width:18px;height:18px;flex:none}
.care-work button:focus-visible,.care-work input:focus-visible,.care-work select:focus-visible,.care-work textarea:focus-visible{outline:2px solid var(--care-accent);outline-offset:2px}
.care-work button:disabled{opacity:.55;cursor:default}
.care-work-grid{display:grid;grid-template-columns:minmax(0,1fr) 280px;gap:24px;align-items:start;max-width:1540px;margin:auto}
.care-work-main{display:flex;flex-direction:column;gap:20px;min-width:0}
.care-work-side{display:flex;flex-direction:column;gap:16px;position:sticky;top:0;min-width:0}
.care-work-side .care-panel{padding:18px}
.care-work-section{padding:20px;gap:14px;border-radius:16px;box-shadow:0 2px 8px #152f4104}
.care-section-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.care-section-head h2{font-size:16px;margin:0;font-weight:650}
.care-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
.care-stat{display:flex;flex-direction:column;gap:7px;padding:18px 16px;border:1px solid var(--care-border);border-radius:14px;background:var(--care-surface)}
.care-stat>span{color:var(--care-muted);font-size:13px}
.care-stat strong{font-size:26px;line-height:1.25;font-weight:650;font-variant-numeric:tabular-nums}
.care-stat small{color:var(--care-muted);font-size:12px}
.care-empty{padding:25px 16px;text-align:center;display:flex;flex-direction:column;gap:10px;align-items:center;color:var(--care-muted)}
.care-empty strong{font-size:15px;color:var(--care-text);font-weight:550}
.care-empty p{font-size:13px;margin:0;max-width:420px}
.care-empty .care-btn{margin-top:4px}
.care-task-row{display:flex;align-items:center;gap:12px;padding:14px 0;border-top:1px solid var(--care-border);min-width:0;flex-wrap:wrap}
.care-task-row:first-child{border-top:0}
.care-task-detail{flex:1;min-width:120px;overflow-wrap:anywhere}
.care-task-detail strong{font-size:14px;font-weight:600}
.care-task-time{font-size:14px;font-variant-numeric:tabular-nums;color:var(--care-muted);min-width:46px}
.care-task-done{text-decoration:line-through;color:var(--care-muted)}
.care-task-row .care-memory-actions{margin:0;gap:12px}
.care-work-form{border-color:var(--care-accent);padding:22px;scroll-margin:18px}
.care-work-form .care-memory-edit{margin:0;border:0;padding:4px 0 0}
.care-work-form .care-memory-edit p{margin:0}
.care-work-form .care-memory-edit>.care-btn{align-self:flex-start;min-width:110px;justify-content:center}
.care-log-row,.care-history-row{padding:16px 0;border-bottom:1px solid var(--care-border)}
.care-log-row:last-child,.care-history-row:last-child{border-bottom:0}
.care-log-row p{margin:8px 0 0;white-space:pre-wrap;overflow-wrap:anywhere}
.care-log-row strong{overflow-wrap:anywhere}
.care-record-filters{display:flex;align-items:center;gap:20px;flex-wrap:wrap}
.care-chart svg{display:block;width:100%;max-height:300px;margin-top:8px;overflow:visible}
.care-chart text{font-size:12px;fill:var(--care-muted)}
.care-chart-empty{padding:30px 8px;text-align:center;background:var(--care-tint);border-radius:10px}
.care-calendar-toolbar{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px}
.care-calendar-grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:6px}
.care-weekday{text-align:center;font-size:12px;color:var(--care-muted);padding:8px}
.care-calendar-day{display:flex;flex-direction:column;align-items:flex-start;justify-content:space-between;gap:6px;min-height:76px;padding:10px;border:1px solid var(--care-border);border-radius:10px;background:var(--care-surface);color:var(--care-text);font:inherit;cursor:pointer}
.care-calendar-day small{font-size:11px;color:var(--care-accent)}
.care-calendar-day:hover{border-color:var(--care-accent)}
.care-calendar-selected{border-color:var(--care-accent);box-shadow:inset 0 0 0 1px var(--care-accent);background:var(--care-tint)}
.care-work-mobile-nav{display:flex;gap:8px;overflow:auto;margin:0 0 20px;padding:4px 2px}
.care-work-mobile-nav .care-tab{white-space:nowrap;flex:none}
body:has([class*="_logoRow"] [class*="_wide"]) .care-work-mobile-nav{display:none}
@container carework (max-width:1000px){.care-work-grid{grid-template-columns:minmax(0,1fr) 250px;gap:18px}.care-stats{grid-template-columns:repeat(2,minmax(0,1fr))}}
@container carework (max-width:650px){.care-work-grid{grid-template-columns:minmax(0,1fr)}.care-work-side{position:static;display:flex;order:-1}.care-work-side>.care-panel:nth-child(2){display:none}.care-work-side>.care-panel:last-child{padding:10px 14px}}
@media(max-width:1050px){.care-work{padding:22px 18px}.care-work-head{align-items:flex-start;flex-direction:column;gap:12px}.care-work-head h1{font-size:24px}.care-profile-body{padding:16px}.care-work-mobile-nav{display:flex!important}}
@media(max-width:600px){.care-work-side{display:flex}.care-work-section{padding:15px}.care-calendar-day{padding:7px;min-height:58px}.care-calendar-day small{font-size:10px}.care-work-head-actions{gap:6px}.care-stats{gap:8px}.care-stat{padding:14px}.care-task-row{gap:8px}}
`;
		function mountStyle() {
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-elder-care";
			tag.textContent = CSS;
			document.head.appendChild(tag);
			return () => tag.remove();
		}

		// ── 插件入口 ─────────────────────────────────────────────────────────
		// 远程接口要连同具体名字一起声明（remote.agentPresets：切换会话的智能体）。
		const inject = ["slots", "locale", "sessions", "workspaces", "uiWorkspace", "typert", "remote", "remote.agentPresets"];

		function apply(ctx) {
			ctx.effect(mountStyle, "care-ui: style");

			const sessionsSvc = () => ctx.sessions ?? ctx.get?.("sessions");
			const workspacesSvc = () => ctx.workspaces ?? ctx.get?.("workspaces");
			const uiWorkspaceSvc = () => ctx.uiWorkspace ?? ctx.get?.("uiWorkspace");
			let origStartSession = null;
			let memoryReady = false;
			let memoryReadyPromise = null;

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

			const ensureElderSession = async (patientId, { forceNew = false, workspaceId } = {}) => {
				const sSvc = sessionsSvc();
				if (!sSvc || !patientId) return null;
				const listState = sSvc.list.getSnapshot();
				const archived = archivedSet();
				const map = snapshot.sessionMap || {};
				const owned = (listState?.ids ?? [])
					.map((id) => listState.byId?.[id])
					.filter((row) => row && !row.parentId && row.origin !== "subagent" && !archived.has(row.id) && row.projectionValues?.agentPreset === PRESET && map[row.id] === patientId)
					.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
				if (forceNew) {
					const existingBlank = owned.find((row) => row.blank);
					if (existingBlank) return existingBlank.id;
				} else {
					const recentChat = owned.find((row) => !row.blank) || owned[0];
					if (recentChat) return recentChat.id;
				}
				const wsId = workspaceId ?? pickWorkspaceId();
				const createdId = await sSvc.create({
					...(wsId ? { workspaceId: wsId } : {}),
					agentPreset: PRESET
				});
				setCare({ sessionMap: { ...snapshot.sessionMap, [createdId]: patientId } });
				if (memoryApi) {
					const boundView = await memoryDirect("bindCareSession", { session_id: createdId, patient_id: patientId });
					setPatient(boundView);
				}
				return createdId;
			};

			let reconciling = false;
			const reconcileCareMode = async () => {
				if (!snapshot.active || !memoryReady || snapshot.switching || reconciling) return;
				const sSvc = sessionsSvc();
				const uiWs = uiWorkspaceSvc();
				if (!sSvc || !uiWs) return;
				const listState = sSvc.list.getSnapshot();
				if (listState?.phase && listState.phase !== "ready") return;
				if (typeof document !== "undefined") document.body.dataset.care = currentMainId() || "active";
				const mainId = currentMainId();
				const mainRow = mainId ? listState?.byId?.[mainId] : undefined;
				const archived = archivedSet();
				if (mainRow && !archived.has(mainRow.id) && mainRow.projectionValues?.agentPreset === PRESET) {
					const bound = snapshot.sessionMap?.[mainRow.id];
					if (bound) {
						if (snapshot.activePatientId !== bound) refreshMemory(mainRow.id);
						return;
					}
					const targetPatient = snapshot.activePatientId || (await memoryDirect("overview", {})).id;
					const view = await memoryDirect("bindCareSession", { session_id: mainRow.id, patient_id: targetPatient });
					setPatient(view, { sessionId: mainRow.id });
					return;
				}
				reconciling = true;
				try {
					let patientId = snapshot.activePatientId;
					if (!patientId && memoryApi) {
						const info = await memoryDirect("overview", {});
						setPatient(info);
						patientId = info.id;
					}
					if (!patientId) return;
					const targetId = await ensureElderSession(patientId, { forceNew: false });
					if (targetId && snapshot.active) {
						uiWs.openSession(targetId);
						setCare({ sessionId: targetId });
					}
				} catch (error) {
					ctx.logger?.warn?.(error);
				} finally {
					reconciling = false;
				}
			};

			const descriptors = ["read", "overview", "bindCareSession", "review", "history", "search", "createPatient", "updatePatient", "selectPatient", "addRecord", "careRead", "careSave", "careDose", "careComplete", "careRetract", "careHistory"].map(method => ({
				id: `dsh-elder-care:careMemory/${method}`, service: "careMemory", namespace: "careMemory", method,
				invocation: { kind: "direct" }, parameters: [{ name: "request", wire: "request", source: "json", codec: {
					mode: "strict", typeSymbol: `CareMemory.${method}.Request`, create: () => ({ parse(value) {
						if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("记忆请求格式不正确。");
						return value;
					} })
				} }], result: { mode: "src-json" }
			}));
			memoryReadyPromise = Promise.resolve(ctx.effect(async () => {
				const dispose = await ctx.remote.$mount({ package: "dsh-elder-care", descriptors });
				memoryApi = ctx.get("remote.careMemory");
				try {
					const info = await memoryDirect("overview", {});
					setPatient(info);
				} catch (error) {
					setCare({ memoryError: error.message });
				}
				memoryReady = true;
				await reconcileCareMode();
				return () => {
					memoryReady = false;
					return dispose?.();
				};
			}, "care-ui: memory RPC")).catch(error => setCare({ memoryError: error.message }));

			// 拦截照护模式下的全局“新建会话”（顶栏标志、快捷键 Ctrl+N、折叠栏加号），保持留在照护助手并为当前老人新建对话。
			ctx.effect(() => {
				const uiWs = uiWorkspaceSvc();
				if (!uiWs || typeof uiWs.startSession !== "function") return () => {};
				origStartSession = uiWs.startSession.bind(uiWs);
				uiWs.startSession = (workspaceId, options) => {
					if (snapshot.active && options?.agentPreset === undefined) {
						careRuntime.newCareChat(workspaceId);
						return;
					}
					return origStartSession(workspaceId, options);
				};
				return () => {
					uiWs.startSession = origStartSession;
					origStartSession = null;
				};
			}, "care-ui: sticky new-session guard");

			// 同步会话与归档状态：普通 dsh 侧边栏隐藏照护会话，照护模式下防止意外掉回普通会话。
			ctx.effect(() => {
				if (typeof document === "undefined") return () => {};
				const filterStyle = document.createElement("style");
				filterStyle.dataset.plugin = "dsh-elder-care-session-filter";
				document.head.appendChild(filterStyle);
				const escCss = (s) => (typeof window !== "undefined" && window.CSS?.escape) ? window.CSS.escape(s) : String(s).replace(/["\\]/g, "\\$&");
				const syncAll = () => {
					const ws = workspacesSvc()?.list?.getSnapshot?.();
					const nextArchived = ws?.archivedSessionIds ?? [];
					if (nextArchived.length !== snapshot.archivedIds.length || nextArchived.some((id, i) => id !== snapshot.archivedIds[i])) {
						snapshot = { ...snapshot, archivedIds: nextArchived };
						for (const fn of subscribers) fn();
					}
					const listState = sessionsSvc()?.list?.getSnapshot?.();
					const careIds = new Set(Object.keys(snapshot.sessionMap || {}));
					for (const id of listState?.ids ?? []) {
						if (listState.byId?.[id]?.projectionValues?.agentPreset === PRESET) careIds.add(id);
					}
					filterStyle.textContent = [...careIds]
						.map((id) => `body:not([data-care]) [data-row-key="session:${escCss(id)}"]{display:none!important}`)
						.join("\n");
					if (snapshot.active) reconcileCareMode();
				};
				const stops = [
					sessionsSvc()?.list?.subscribe?.(syncAll),
					workspacesSvc()?.list?.subscribe?.(syncAll),
					subscribeCare(syncAll)
				].filter(Boolean);
				syncAll();
				return () => {
					for (const stop of stops) stop();
					filterStyle.remove();
				};
			}, "care-ui: session isolation & sticky guard");

			// 上一版曾把界面语言切到自定义的"中文（照护版）"。现在不再改全局文案，把存下来的选择改回中文。
			const restoreLocale = () => {
				try {
					window.localStorage.removeItem("care-ui.locale-applied");
					if (ctx.locale.preference === "zh-care") ctx.locale.setLocale("zh");
				} catch (error) {
					ctx.logger?.warn?.(error);
				}
			};
			restoreLocale();
			ctx.effect(() => {
				const timer = setTimeout(restoreLocale, 3000);
				return () => clearTimeout(timer);
			}, "care-ui: locale restore");

			const inputOf = (sessionId) => {
				const actx = sessionsSvc()?.scope?.(sessionId);
				const conversation = actx?.get("conversation");
				return conversation === undefined ? undefined : conversation.input.for(actx);
			};
			const select = (sessionId, preset) => {
				ctx.remote?.agentPresets?.select?.(sessionId, preset)?.catch?.((error) => ctx.logger?.warn?.(error));
			};

			careRuntime = {
				enter: async (fromSessionId) => {
					const originId = fromSessionId || currentMainId();
					const originPreset = originId ? sessionsSvc()?.list?.getSnapshot?.()?.byId?.[originId]?.projectionValues?.agentPreset : undefined;
					if (originId && originPreset !== PRESET) writeLastNormal(originId);
					writeSavedActive(true);
					if (typeof document !== "undefined") document.body.dataset.care = "active";
					setCare({ active: true, switching: true, page: "today", memoryError: "", createForm: false });
					if (!memoryApi && memoryReadyPromise) await memoryReadyPromise;
					const sSvc = sessionsSvc(), uiWs = uiWorkspaceSvc();
					if (!sSvc || !uiWs || !memoryApi) {
						setCare({ switching: false });
						if (originId) select(originId, PRESET);
						return;
					}
					try {
						const info = await memoryDirect("overview", snapshot.activePatientId ? { patient_id: snapshot.activePatientId } : {});
						setPatient(info);
						const targetId = await ensureElderSession(info.id, { forceNew: false, workspaceId: pickWorkspaceId(originId) });
						if (targetId) {
							uiWs.openSession(targetId);
							setCare({ active: true, switching: false, sessionId: targetId, page: "today" });
						} else {
							setCare({ switching: false });
						}
					} catch (error) {
						setCare({ switching: false, memoryError: error.message });
					}
				},
				leave: (fromSessionId) => {
					writeSavedActive(false);
					setCare({ active: false, switching: false, page: "today", createForm: false });
					if (typeof document !== "undefined") {
						delete document.body.dataset.care;
						delete document.body.dataset.careWide;
						delete document.body.dataset.carePage;
						document.body.style.removeProperty("--care-col");
						document.querySelectorAll(".care-nav-host").forEach((el) => el.remove());
					}
					const sSvc = sessionsSvc(), uiWs = uiWorkspaceSvc();
					if (!sSvc || !uiWs) {
						if (fromSessionId) select(fromSessionId, DEFAULT_PRESET);
						return;
					}
					const listState = sSvc.list.getSnapshot();
					const archived = archivedSet();
					const isNormal = (id) => {
						const row = listState?.byId?.[id];
						return !!row && !row.parentId && row.origin !== "subagent" && !archived.has(id) && row.projectionValues?.agentPreset !== PRESET && !snapshot.sessionMap?.[id];
					};
					const savedNormal = readLastNormal();
					if (savedNormal && isNormal(savedNormal)) {
						uiWs.openSession(savedNormal);
						return;
					}
					const recentNormal = [...(listState?.ids ?? [])]
						.filter(isNormal)
						.sort((a, b) => (listState.byId?.[b]?.updatedAt ?? 0) - (listState.byId?.[a]?.updatedAt ?? 0))[0];
					if (recentNormal) {
						uiWs.openSession(recentNormal);
						return;
					}
					const start = origStartSession ?? uiWs.startSession.bind(uiWs);
					start(pickWorkspaceId(fromSessionId), { agentPreset: DEFAULT_PRESET });
				},
				switchElder: async (patientId) => {
					if (!patientId) return;
					const sSvc = sessionsSvc(), uiWs = uiWorkspaceSvc();
					if (!sSvc || !uiWs) {
						setPatient(await memoryCall("selectPatient", { patient_id: patientId }));
						return;
					}
					setCare({ switching: true, memoryError: "", createForm: false });
					try {
						const info = await memoryDirect("overview", { patient_id: patientId });
						setPatient(info);
						const targetId = await ensureElderSession(patientId, { forceNew: false });
						if (targetId) {
							uiWs.openSession(targetId);
							setCare({ switching: false, sessionId: targetId });
						} else {
							setCare({ switching: false });
						}
					} catch (error) {
						setCare({ switching: false, memoryError: error.message });
						throw error;
					}
				},
				newCareChat: async (workspaceId) => {
					writeSavedActive(true);
					if (typeof document !== "undefined") document.body.dataset.care = currentMainId() || "active";
					setCare({ active: true, switching: true, memoryError: "", createForm: false });
					try {
						let patientId = snapshot.activePatientId;
						if (!patientId && memoryApi) {
							const info = await memoryDirect("overview", {});
							setPatient(info);
							patientId = info.id;
						}
						if (!patientId) {
							setCare({ switching: false });
							return;
						}
						const targetId = await ensureElderSession(patientId, { forceNew: true, workspaceId });
						if (targetId) {
							uiWorkspaceSvc()?.openSession(targetId);
							setCare({ active: true, switching: false, sessionId: targetId, page: "chat" });
						} else {
							setCare({ switching: false, page: "chat" });
						}
					} catch (error) {
						setCare({ switching: false, memoryError: error.message });
					}
				},
				openElderSession: (targetSessionId) => {
					if (!targetSessionId) return;
					writeSavedActive(true);
					uiWorkspaceSvc()?.openSession(targetSessionId);
					setCare({ active: true, sessionId: targetSessionId, page: "chat", createForm: false });
				},
				archiveElderSession: async (targetSessionId) => {
					const uiWs = uiWorkspaceSvc();
					if (!uiWs || !targetSessionId) return;
					const wasCurrent = targetSessionId === currentMainId() || targetSessionId === snapshot.sessionId;
					const patientId = snapshot.activePatientId;
					try {
						await uiWs.archiveSession(targetSessionId, { stopActivity: true });
						const nextArchived = [...new Set([...snapshot.archivedIds, targetSessionId])];
						setCare({ archivedIds: nextArchived });
						if (wasCurrent && patientId && snapshot.active) {
							const nextId = await ensureElderSession(patientId, { forceNew: false });
							if (nextId) {
								uiWs.openSession(nextId);
								setCare({ sessionId: nextId });
							}
						}
					} catch (error) {
						setCare({ memoryError: error.message });
					}
				}
			};
			exports.__careRuntime = () => careRuntime;

			// 输入框上方：普通会话里的入口；照护会话里的首屏、快捷问题、安全提示、右侧栏、档案页。
			ctx.slots.inject("conversation.input.dock", () => ctx.slots.register({
				name: "conversation.input.dock",
				id: "care",
				order: 30,
				inject: (sessionId) => ({
					fill: (text) => inputOf(sessionId)?.setDraft(text),
					enter: () => careRuntime.enter(sessionId),
					leave: () => careRuntime.leave(sessionId)
				})
			}, CareDock));

			// 左侧栏底部（设置上方）：普通 dsh 模式下随时可一键进入养老照护助手。
			ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
				name: "sidebar.footer.action",
				id: "dsh-elder-care-entry",
				order: 10
			}, CareSidebarEntry));

			// 每轮末尾：答复卡片。点追问的选项会把它作为下一条消息发出去。
			ctx.slots.inject("conversation.chat.turnTail", () => ctx.slots.register({
				name: "conversation.chat.turnTail",
				id: "dsh-elder-care",
				inject: (sessionId) => ({
					ask: (text) => {
						const input = inputOf(sessionId);
						if (input === undefined) return;
						input.setDraft(text);
						setTimeout(() => input.actions.submit(), 80);
					}
				})
			}, CareTurnTail));

			// 工作步骤列表里的 present_care_answer：只显示一行。
			ctx.slots.inject("tool.call.toolview", () => ctx.slots.register({
				name: "tool.call.toolview",
				key: ANSWER_TOOL
			}, AnswerToolRow));
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
