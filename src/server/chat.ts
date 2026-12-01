// Chat commands. A fixed syntax works with no key; with an OpenRouter key, plain language
// (English or Korean) is mapped to the same commands. Every change is clamped to the hard ceilings.
import type { Desk } from "../desk/desk";
import { ChatIntent } from "../desk/schemas";
import { findMarketId } from "../market/ids";
import type { Journal } from "../state/journal";
import type { SettingsStore } from "../state/settings";
import type { LlmClient, RiskLevel, Settings } from "../types";

export type Lang = "en" | "ko";
export const detectLang = (text: string): Lang => (/[가-힣]/.test(text) ? "ko" : "en");

type Field = NonNullable<ChatIntent["field"]>;
const FIELD_MAP: Record<Field, keyof Settings> = {
  size: "maxTradeQuote",
  position: "maxPositionQuote",
  frequency: "decisionIntervalSec",
  cooldown: "cooldownSec",
  trades_per_hour: "maxTradesPerHour",
  stop_loss: "stopLossPct",
  take_profit: "takeProfitPct",
  slippage: "maxSlippageBps",
  daily_loss: "dailyLossLimitQuote",
};

const ALIASES: [RegExp, Field][] = [
  [/^(size|trade|크기|규모)$/, "size"],
  [/^(position|pos|max-position|포지션한도)$/, "position"],
  [/^(freq|frequency|interval|빈도|주기)$/, "frequency"],
  [/^(cooldown|쿨다운)$/, "cooldown"],
  [/^(trades|trades-per-hour|tph|횟수)$/, "trades_per_hour"],
  [/^(stop|stoploss|stop-loss|sl|손절)$/, "stop_loss"],
  [/^(tp|takeprofit|take-profit|익절)$/, "take_profit"],
  [/^(slippage|slip|슬리피지)$/, "slippage"],
  [/^(loss|daily-loss|dailyloss|일일손실)$/, "daily_loss"],
];

/** Fixed command syntax. Returns undefined when the text is not a known command. */
export function parseCommand(text: string): ChatIntent | undefined {
  const t = text.trim().toLowerCase().replace(/^\//, "");
  const [cmd, ...rest] = t.split(/\s+/);
  const arg = rest.join(" ");
  const simple: Record<string, ChatIntent["command"]> = {
    help: "help", "도움말": "help", status: "status", "상태": "status",
    positions: "positions", pos: "positions", "포지션": "positions",
    pnl: "pnl", "손익": "pnl", trades: "trades", "거래": "trades", "거래내역": "trades",
    why: "why", "이유": "why", pause: "pause", "정지": "pause", "일시정지": "pause",
    resume: "resume", "재개": "resume", kill: "kill", "긴급정지": "kill", unkill: "unkill", "긴급해제": "unkill", run: "run", "실행": "run",
  };
  if (simple[cmd] && !(cmd === "trades" && /^\d/.test(arg))) return { command: simple[cmd], value: arg || null };
  if (cmd === "risk" || cmd === "위험" || cmd === "리스크") {
    const lv = ({ low: "low", "낮음": "low", medium: "medium", "보통": "medium", high: "high", "높음": "high" } as Record<string, RiskLevel>)[rest[0]];
    return lv ? { command: "risk", level: lv } : { command: "help" };
  }
  if (cmd === "assets" || cmd === "targets" || cmd === "자산") {
    return { command: "targets", assets: arg.split(/[\s,]+/).filter(Boolean).map((a) => a.toUpperCase()) };
  }
  if ((cmd === "buy" || cmd === "sell" || cmd === "매수" || cmd === "매도") && rest.length >= 2) {
    const v = Number(rest[1]);
    if (Number.isFinite(v)) return { command: cmd === "buy" || cmd === "매수" ? "buy" : "sell", assets: [rest[0].toUpperCase()], value: v };
  }
  if (cmd === "set" && rest.length >= 2) return parseCommand(rest.join(" "));
  for (const [re, field] of ALIASES) {
    if (re.test(cmd) && rest.length >= 1 && Number.isFinite(Number(rest[0]))) return { command: "set", field, value: Number(rest[0]) };
  }
  return undefined;
}

const INTENT_SYSTEM = `You map a trader's chat message (English or Korean) to one command for a trading desk.
Commands: status, positions, pnl, trades, why (explain the last decision), set (field + value), risk (level low|medium|high),
targets (assets list, e.g. ["HSK","ETH"]), pause, resume, kill (emergency stop), unkill, buy/sell (assets:[id], value: amount in quote currency),
run (run a desk round now), help, chat (anything else; put a short answer in reply).
Fields for set: size (max per trade, quote), position (max per asset, quote), frequency (seconds between desk rounds),
cooldown (seconds), trades_per_hour, stop_loss (percent), take_profit (percent), slippage (basis points), daily_loss (quote).
"trade less often" means frequency up. Reply with one JSON object only:
{"command":"...","field":null,"value":null,"level":null,"assets":null,"reply":null}`;

export interface ChatDeps {
  desk: Desk;
  settings: SettingsStore;
  journal: Journal;
  llm: LlmClient;
  model?: string;
  marketIds: string[];
  onSettings?: () => void;
}

const fmt = (n: number, d = 2) => (Math.abs(n) >= 1000 ? n.toFixed(0) : n.toFixed(d));

export type Role = "admin" | "public";

/** What a visitor without the owner token may do. Everything else (limits, pause, kill, targets) is owner-only. */
const PUBLIC_COMMANDS = new Set<ChatIntent["command"]>(["help", "status", "positions", "pnl", "trades", "why", "buy", "sell", "chat"]);

/** Shared budget for model calls from public chat, so visitors cannot use up the free model quota the desk needs. */
const publicLlm = { windowStart: 0, used: 0, max: 30, windowMs: 10 * 60_000 };
function publicLlmAllowed(now = Date.now()): boolean {
  if (now - publicLlm.windowStart > publicLlm.windowMs) {
    publicLlm.windowStart = now;
    publicLlm.used = 0;
  }
  if (publicLlm.used >= publicLlm.max) return false;
  publicLlm.used++;
  return true;
}

function stateSummary(deps: ChatDeps): string {
  const pv = deps.desk.view();
  const s = deps.settings.get();
  const d = deps.desk.lastDecision;
  return JSON.stringify({
    equity: Number(pv.equity.toFixed(4)), currency: pv.quoteSymbol, dayPnlBeforeFees: Number(pv.tradingDayPnl.toFixed(4)), totalPnlBeforeFees: Number(pv.tradingPnl.toFixed(4)), feesPaid: Number(pv.feesTotal.toFixed(4)), netPnlAfterFees: Number(pv.totalPnl.toFixed(4)),
    positions: pv.positions.map((p) => ({ id: p.marketId, qty: Number(p.qty.toPrecision(5)), unrealizedPct: Number(p.unrealizedPct.toFixed(2)) })),
    riskLevel: s.riskLevel, maxTrade: s.maxTradeQuote, paused: s.paused, markets: deps.marketIds,
    lastDecision: d ? { analyst: `${d.proposal.action} ${d.proposal.marketId ?? ""}: ${d.proposal.reason}`, riskOfficer: d.review ? `${d.review.verdict}: ${d.review.reason}` : null, outcome: d.outcome } : null,
  });
}

export async function handleChat(text: string, deps: ChatDeps, by = "dashboard", role: Role = "admin"): Promise<string> {
  const lang = detectLang(text);
  const ko = lang === "ko";
  let intent = parseCommand(text);
  if (!intent && deps.llm.enabled && (role === "admin" || publicLlmAllowed())) {
    try {
      const sys = INTENT_SYSTEM + (role === "public" ? `
The user is a visitor. For questions, use command "chat" and answer in reply (2-4 plain sentences, in the user's language) using this desk state: ${stateSummary(deps)}` : "");
      const r = ChatIntent.safeParse(await deps.llm.json(sys, text, deps.model));
      if (r.success) intent = r.data;
    } catch {
      // fall through to help
    }
  }
  if (!intent) return ko ? "명령을 이해하지 못했습니다. 'help' 또는 '도움말'을 입력하세요." : "I didn't get that. Type 'help' for commands.";
  if (role === "public" && !PUBLIC_COMMANDS.has(intent.command)) {
    return ko
      ? "이 명령은 데스크 운영자만 사용할 수 있습니다. 상태, 이유, 포지션을 묻거나 '매수 tWETH 5'처럼 거래를 제안해 보세요."
      : "Only the desk owner can do that. You can ask questions (status, why, positions) or suggest a trade, e.g. 'buy tWETH 5'.";
  }
  return run(intent, deps, lang, by, role);
}

function change(deps: ChatDeps, patch: Partial<Settings>, by: string): { settings: Settings; capped: string[] } {
  const r = deps.settings.update(patch);
  deps.journal.append("settings", { ...patch, by, capped: r.capped });
  deps.onSettings?.();
  return r;
}

async function run(i: ChatIntent, deps: ChatDeps, lang: Lang, by: string, role: Role = "admin"): Promise<string> {
  const ko = lang === "ko";
  const { desk } = deps;
  const pv = desk.view();
  const cur = pv.quoteSymbol;
  const s = deps.settings.get();

  switch (i.command) {
    case "help":
      if (role === "public")
        return ko
          ? "누구나 사용 가능: 상태, 포지션, 손익, 거래, 이유, 자유 질문, 거래 제안 (예: 매수 tWETH 5). 제안은 분석가, 리스크 담당, 리스크 엔진을 모두 통과해야 체결됩니다."
          : "Anyone can: ask status, positions, pnl, trades, why, or any question in plain English or Korean, and suggest a trade (e.g. buy tWETH 5). A suggestion trades only if the risk officer and every risk rule approve it.";
      return ko
        ? "명령: 상태, 포지션, 손익, 거래, 이유, 크기 50, 빈도 120, 손절 5, 리스크 낮음|보통|높음, 자산 HSK,ETH, 매수 HSK 20, 매도 HSK 20, 정지, 재개, 긴급정지, 긴급해제, 실행"
        : "Commands: status, positions, pnl, trades, why, size 50, freq 120, cooldown 300, trades 4, stop 5, tp 8, slippage 50, loss 30, risk low|medium|high, assets HSK,ETH, buy HSK 20, sell HSK 20, pause, resume, kill, unkill, run";
    case "status":
    case "pnl": {
      const head = ko
        ? `자산 ${fmt(pv.equity)} ${cur} | 거래 손익(수수료 제외) 오늘 ${fmt(pv.tradingDayPnl)}, 누적 ${fmt(pv.tradingPnl)} | 수수료 ${fmt(pv.feesTotal)} | 수수료 포함 순손익 ${fmt(pv.totalPnl)}`
        : `Equity ${fmt(pv.equity)} ${cur} | trading P&L before fees: today ${fmt(pv.tradingDayPnl)}, total ${fmt(pv.tradingPnl)} | fees paid ${fmt(pv.feesTotal)} | net after fees ${fmt(pv.totalPnl)}`;
      if (i.command === "pnl") return head;
      const st = s.killSwitch ? (ko ? "긴급정지" : "KILL SWITCH ON") : s.paused ? (ko ? "정지됨" : `paused${s.pauseReason ? ` (${s.pauseReason})` : ""}`) : ko ? "운영 중" : "running";
      return `${head}\n${ko ? "상태" : "Desk"}: ${st} | ${ko ? "리스크" : "risk"} ${s.riskLevel} | ${ko ? "1회 최대" : "max trade"} ${fmt(s.maxTradeQuote)} | ${ko ? "주기" : "every"} ${s.decisionIntervalSec}s | ${ko ? "자산" : "assets"} ${s.targets.join(",")}`;
    }
    case "positions":
      if (!pv.positions.length) return ko ? `포지션 없음. 현금 ${fmt(pv.cash)} ${cur}` : `No open positions. Cash ${fmt(pv.cash)} ${cur}`;
      return pv.positions
        .map((p) => `${p.marketId}: ${p.qty.toPrecision(5)} @ ${p.avgCost.toPrecision(5)} -> ${p.mark.toPrecision(5)} (${p.unrealizedPct >= 0 ? "+" : ""}${p.unrealizedPct.toFixed(2)}%, ${fmt(p.unrealized)} ${cur})`)
        .concat(`${ko ? "현금" : "Cash"} ${fmt(pv.cash)} ${cur}`)
        .join("\n");
    case "trades": {
      const f = desk.portfolio.fills.slice(-5).reverse();
      if (!f.length) return ko ? "아직 거래가 없습니다." : "No trades yet.";
      return f.map((x) => `${new Date(x.ts).toISOString().slice(5, 16).replace("T", " ")} ${x.side} ${x.baseQty.toPrecision(5)} ${x.marketId} @ ${x.price.toPrecision(6)}${x.txHash ? ` tx ${x.txHash.slice(0, 10)}…` : ""}`).join("\n");
    }
    case "why": {
      const d = desk.lastDecision;
      if (!d) return ko ? "아직 결정이 없습니다." : "No decision yet.";
      const p = d.proposal;
      return [
        `${ko ? "분석가" : "Analyst"}: ${p.action}${p.marketId ? ` ${p.marketId}` : ""}${p.sizeQuote ? ` ${fmt(p.sizeQuote)} ${cur}` : ""}. ${p.reason}`,
        d.review ? `${ko ? "리스크 담당" : "Risk officer"}: ${d.review.verdict}. ${d.review.reason}` : "",
        `${ko ? "결과" : "Outcome"}: ${d.outcome}`,
      ].filter(Boolean).join("\n");
    }
    case "set": {
      if (!i.field || i.value === null || i.value === undefined || !Number.isFinite(Number(i.value))) return ko ? "값이 필요합니다. 예: 크기 50" : "Needs a number, e.g. size 50";
      const key = FIELD_MAP[i.field];
      const r = change(deps, { [key]: Number(i.value) } as Partial<Settings>, by);
      const v = r.settings[key] as number;
      return r.capped.length
        ? ko ? `${i.field} = ${v}. 요청 값은 한도 밖이라 조정되었습니다.` : `${i.field} set to ${v}. The value you asked for was outside the hard limit in .env, so it was capped.`
        : ko ? `${i.field} = ${v}` : `${i.field} set to ${v}`;
    }
    case "risk": {
      if (!i.level) return ko ? "낮음, 보통, 높음 중 선택하세요." : "Pick low, medium or high.";
      const { presetSettings } = await import("../config");
      const p = presetSettings(i.level, deps.settings.ceilings, s.targets);
      const r = change(deps, { ...p, paused: s.paused, pauseReason: s.pauseReason, killSwitch: s.killSwitch, targets: s.targets }, by);
      const n = r.settings;
      return ko
        ? `리스크 ${i.level}: 1회 ${fmt(n.maxTradeQuote)}, 자산당 ${fmt(n.maxPositionQuote)}, 손절 ${n.stopLossPct}%, 슬리피지 ${n.maxSlippageBps}bps, 시간당 ${n.maxTradesPerHour}회`
        : `Risk ${i.level}: ${fmt(n.maxTradeQuote)} per trade, ${fmt(n.maxPositionQuote)} per asset, stop-loss ${n.stopLossPct}%, slippage ${n.maxSlippageBps} bps, ${n.maxTradesPerHour} trades/hour`;
    }
    case "targets": {
      const want = i.assets ?? [];
      const valid = [...new Set(want.map((a) => findMarketId(a, deps.marketIds)).filter((a): a is string => !!a))];
      if (!valid.length) return ko ? `가능한 자산: ${deps.marketIds.join(", ")}` : `Available assets: ${deps.marketIds.join(", ")}`;
      change(deps, { targets: valid }, by);
      const skipped = want.filter((a) => !findMarketId(a, deps.marketIds));
      return (ko ? `거래 대상: ${valid.join(", ")}` : `Now trading: ${valid.join(", ")}`) + (skipped.length ? (ko ? ` (알 수 없음: ${skipped.join(", ")})` : ` (unknown: ${skipped.join(", ")})`) : "");
    }
    case "pause":
      change(deps, { paused: true, pauseReason: "paused from chat" }, by);
      return ko ? "정지했습니다. 손절 매도는 계속 작동합니다." : "Paused. Stop-loss exits still run.";
    case "resume":
      if (s.killSwitch) return ko ? "긴급정지가 켜져 있습니다. 먼저 '긴급해제'를 입력하세요." : "The kill switch is on. Send 'unkill' first.";
      change(deps, { paused: false, pauseReason: undefined }, by);
      return ko ? "재개했습니다." : "Resumed.";
    case "kill":
      change(deps, { killSwitch: true, paused: true, pauseReason: "kill switch" }, by);
      return ko ? "긴급정지: 모든 주문이 중단되었습니다. 재시작 후에도 유지됩니다." : "Kill switch on. No orders of any kind until you send 'unkill'. It stays on after a restart.";
    case "unkill":
      change(deps, { killSwitch: false }, by);
      return ko ? "긴급정지 해제. 데스크는 아직 정지 상태입니다. '재개'로 시작하세요." : "Kill switch off. The desk is still paused; send 'resume' to start trading.";
    case "buy":
    case "sell": {
      const id = findMarketId(i.assets?.[0], deps.marketIds);
      const v = Number(i.value);
      const ex = deps.marketIds[0] ?? "HSK";
      if (!id || !(v > 0)) return ko ? `예: 매수 ${ex} 20` : `Format: ${i.command} ${ex} 20 (amount in ${cur})`;
      const out = role === "public" ? await desk.visitorSuggestion(i.command, id, v) : await desk.chatOrder(i.command, id, v);
      return out;
    }
    case "run":
      await desk.runNow();
      return ko ? "라운드를 실행했습니다. 대화 기록을 확인하세요." : "Ran a desk round. See the desk feed for the result.";
    case "chat":
    default:
      return i.reply ?? (ko ? "'도움말'을 입력하세요." : "Type 'help' for commands.");
  }
}
